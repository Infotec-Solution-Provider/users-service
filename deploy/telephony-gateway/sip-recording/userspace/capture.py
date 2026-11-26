"""Convert completed RTPEngine IPv4/G.711 captures into two-channel MP3."""

import ipaddress
import os
import struct
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path

SAMPLE_RATE = 8000
MAX_SECONDS = 3600
MAX_CAPTURE_BYTES = 192 * 1024 * 1024
MAX_AUDIO_BYTES = 16 * 1024 * 1024


class InvalidCapture(ValueError):
    """A finalized capture requires review before it can be sent."""


def decode_alaw(value):
    value ^= 0x55
    exponent = (value >> 4) & 7
    mantissa = (value & 15) << 4
    magnitude = mantissa + 8 if exponent == 0 else (mantissa + 264) << (exponent - 1)
    return magnitude if value & 128 else -magnitude


def decode_mulaw(value):
    value ^= 255
    magnitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7)
    return 132 - magnitude if value & 128 else magnitude - 132


PCM = {0: tuple(struct.pack("<h", decode_mulaw(value)) for value in range(256)),
       8: tuple(struct.pack("<h", decode_alaw(value)) for value in range(256))}


def pcap_packets(source):
    header = source.read(24)
    magic = {b"\xd4\xc3\xb2\xa1": ("<", 1_000_000), b"\xa1\xb2\xc3\xd4": (">", 1_000_000),
             b"\x4d\x3c\xb2\xa1": ("<", 1_000_000_000), b"\xa1\xb2\x3c\x4d": (">", 1_000_000_000)}
    layout = magic.get(header[:4])
    if len(header) != 24 or layout is None:
        raise InvalidCapture("cabeçalho PCAP inválido")
    endian, scale = layout
    if struct.unpack_from(endian + "I", header, 20)[0] not in (12, 101):
        raise InvalidCapture("PCAP sem cabeçalho IP bruto")
    while header := source.read(16):
        if len(header) != 16:
            raise InvalidCapture("PCAP incompleto")
        sec, fraction, size, original_size = struct.unpack(endian + "IIII", header)
        if not 1 <= size <= 65535 or size != original_size or fraction >= scale:
            raise InvalidCapture("pacote PCAP inválido")
        packet = source.read(size)
        if len(packet) != size:
            raise InvalidCapture("pacote PCAP incompleto")
        yield sec + fraction / scale, packet


def g711_packet(ip):
    if len(ip) < 40 or ip[0] >> 4 != 4 or ip[9] != 17:
        return None
    udp_offset = (ip[0] & 15) * 4
    flags_and_offset = struct.unpack_from("!H", ip, 6)[0]
    if udp_offset < 20 or flags_and_offset & 0x3FFF or len(ip) < udp_offset + 20:
        return None
    source_port, _, udp_size, _ = struct.unpack_from("!HHHH", ip, udp_offset)
    if udp_size < 20 or udp_offset + udp_size > len(ip):
        return None
    rtp = ip[udp_offset + 8:udp_offset + udp_size]
    codec = rtp[1] & 127
    if rtp[0] >> 6 != 2 or codec not in PCM:
        return None
    offset = 12 + 4 * (rtp[0] & 15)
    if rtp[0] & 0x10:
        if offset + 4 > len(rtp):
            return None
        extension_words = struct.unpack_from("!H", rtp, offset + 2)[0]
        offset += 4 + 4 * extension_words
    end = len(rtp)
    if rtp[0] & 0x20:
        if not rtp[-1] or rtp[-1] > end - offset:
            return None
        end -= rtp[-1]
    if not 0 < end - offset <= SAMPLE_RATE:
        return None
    tick, ssrc = struct.unpack_from("!II", rtp, 4)
    endpoints = (ipaddress.IPv4Address(ip[12:16]), ipaddress.IPv4Address(ip[16:20]))
    return endpoints, source_port, ssrc, tick, PCM[codec], rtp[offset:end]


def render(capture, output, side_networks, match_destination=False):
    if capture.stat().st_size > MAX_CAPTURE_BYTES:
        raise InvalidCapture("PCAP excede o limite")
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".pcm-") as temp, ExitStack() as stack:
        pcm_paths = [Path(temp) / name for name in ("peer.pcm", "pbx.pcm")]
        pcm = [stack.enter_context(item.open("w+b")) for item in pcm_paths]
        descriptor = os.open(capture, os.O_RDONLY | os.O_NOFOLLOW)
        source = stack.enter_context(os.fdopen(descriptor, "rb"))
        starts, ends, counts = {}, [0, 0], [0, 0]
        answered = None
        for stamp, ip in pcap_packets(source):
            packet = g711_packet(ip)
            if packet is None:
                continue
            endpoints, port, ssrc, tick, table, payload = packet
            address = endpoints[1] if match_destination else endpoints[0]
            side = next((idx for idx, network in enumerate(side_networks) if address in network), None)
            if side is None:
                continue
            if answered is None:
                answered = stamp
            first_tick, first_stamp = starts.setdefault((endpoints, port, ssrc), (tick, stamp))
            delta = ((tick - first_tick + 2**31) % 2**32) - 2**31
            sample = round((first_stamp - answered) * SAMPLE_RATE) + delta
            if sample < 0:
                continue
            last = sample + len(payload)
            if last > MAX_SECONDS * SAMPLE_RATE:
                raise InvalidCapture("RTP excede a duração máxima")
            member = pcm[side]
            member.seek(sample * 2)
            member.write(b"".join(table[encoded] for encoded in payload))
            ends[side] = max(ends[side], last)
            counts[side] += 1
        if not all(counts):
            raise InvalidCapture("sem áudio G.711 dos dois peers autorizados")
        for member in pcm:
            member.truncate(max(ends) * 2)
            member.flush()
        command = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror"]
        for source_path in pcm_paths:
            command.extend(["-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", str(source_path)])
        subprocess.run(command + ["-filter_complex", "amerge=inputs=2", "-ar", "16000",
                                  "-c:a", "libmp3lame", "-b:a", "32k", "-f", "mp3", str(output)],
                       check=True, timeout=120, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if not 16 <= output.stat().st_size <= MAX_AUDIO_BYTES:
        raise InvalidCapture("MP3 excede o limite aceito pelo CRM")
    return answered
