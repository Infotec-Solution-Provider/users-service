#!/usr/bin/env python3
"""Deliver finalized RTPEngine PCAP recordings to the private CRM endpoint."""

import argparse
import base64
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from capture import MAX_AUDIO_BYTES, InvalidCapture, render


METADATA_NAME = re.compile(r"rtpengine-meta-([A-Za-z0-9._%+!~*-]+)-([0-9a-f]{16})\.txt")
CALL_ID = re.compile(r"[A-Za-z0-9._@+%:!~*-]{1,255}")
RECORDING_DETAILS = re.compile(r"direction:(incoming|outgoing)\|extension:(\d{1,32})\|number:(?:\+?\d{1,32})?")
ENDPOINT = "/api/internal/telephony/recordings"


class DeliveryUnavailable(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def private_directory(directory):
    directory.mkdir(mode=0o700, exist_ok=True)
    mode = directory.lstat().st_mode
    if not stat.S_ISDIR(mode) or mode & 0o077:
        raise ValueError(f"Diretório deve ser privado: {directory}")
    return directory


def private_key(path):
    if not path.is_absolute():
        raise ValueError("O arquivo da chave deve ter caminho absoluto")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as source:
        mode = os.fstat(source.fileno()).st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            raise ValueError("O arquivo da chave deve ser privado")
        key = source.read(80).strip()
    if not re.fullmatch(rb"[0-9a-f]{64}", key):
        raise ValueError("A chave deve ter 64 dígitos hexadecimais minúsculos")
    return key


@dataclass(frozen=True)
class Config:
    spool: Path
    endpoint: str
    tenant: str
    extension: str
    keyfile: Path
    timezone: ZoneInfo
    side_networks: tuple
    match_destination: bool = False

    @classmethod
    def load(cls, filename):
        data = json.loads(filename.read_text())
        spool = Path(data["spool"])
        endpoint = urllib.parse.urlsplit(data["endpoint"])
        if not spool.is_absolute() or not spool.is_dir():
            raise ValueError("O spool deve ser um diretório absoluto já criado")
        if (endpoint.path != ENDPOINT or not endpoint.hostname or endpoint.username or endpoint.password
                or endpoint.query or endpoint.fragment
                or not (endpoint.scheme == "https" or (endpoint.scheme == "http" and endpoint.hostname == "127.0.0.1"))):
            raise ValueError("Informe o endpoint privado HTTPS ou HTTP em 127.0.0.1")
        if not re.fullmatch(r"[a-z0-9_-]+", data["tenant"]) or not re.fullmatch(r"\d{1,32}", data["extension"]):
            raise ValueError("Tenant ou ramal inválido")
        networks = tuple(ipaddress.IPv4Network(data[field]) for field in ("peer_media", "pbx_media"))
        if networks[0].overlaps(networks[1]):
            raise ValueError("As redes de mídia dos dois peers devem ser distintas")
        match_destination = data.get("match_destination", False)
        if not isinstance(match_destination, bool):
            raise ValueError("match_destination deve ser booleano")
        keyfile = Path(data["key_file"])
        private_key(keyfile)
        return cls(private_directory(spool), data["endpoint"], data["tenant"], data["extension"],
                   keyfile, ZoneInfo(data["spool_timezone"]), networks, match_destination)


@dataclass(frozen=True)
class Recording:
    call_id: str
    details: str
    started: float
    ended: float
    capture: Path


def read_recording(metadata, capture, config):
    filename = METADATA_NAME.fullmatch(metadata.name)
    call_id = urllib.parse.unquote(filename[1], errors="strict")
    if not CALL_ID.fullmatch(call_id):
        raise InvalidCapture("SIP Call-ID inválido")
    with os.fdopen(os.open(metadata, os.O_RDONLY | os.O_NOFOLLOW), "rb") as file:
        content = file.read(65537)
    if len(content) > 65536 or capture.is_symlink() or not capture.is_file():
        raise InvalidCapture("metadados ou PCAP inválidos")
    lines = content.decode("utf-8", errors="strict").splitlines()
    if not lines or lines[0] != str(capture):
        raise InvalidCapture("PCAP fora do spool esperado")
    details = [(line, RECORDING_DETAILS.fullmatch(line)) for line in lines if line.startswith("direction:")]
    if len(details) != 1 or not details[0][1] or details[0][1][2] != config.extension:
        raise InvalidCapture("ramal ou direção fora do piloto")
    times = {}
    for line in lines:
        if line.startswith(("call start time: ", "call end time: ")):
            name, value = line.split(": ", 1)
            if name in times or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}", value):
                raise InvalidCapture("horário da chamada inválido")
            times[name] = datetime.fromisoformat(value).replace(tzinfo=config.timezone).timestamp()
    started, ended = times.get("call start time"), times.get("call end time")
    if started is None or ended is None or ended < started:
        raise InvalidCapture("horário da chamada incompleto")
    # The PCAP metadata rounds seconds down. The gateway can close the stream in the same second as its first packet.
    return Recording(call_id, details[0][0], started, ended + 0.999999, capture)


def deliver(config, recording, answered, mp3):
    if not recording.started <= answered <= recording.ended:
        raise InvalidCapture("RTP fora do intervalo da chamada")
    if mp3.stat().st_size > MAX_AUDIO_BYTES:
        raise InvalidCapture("MP3 excede o limite aceito pelo CRM")
    boundary = secrets.token_hex(24)
    part = f'--{boundary}\r\nContent-Disposition: form-data; name="ngfile"; filename="mix.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n'
    body = part.encode() + mp3.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    try:
        key = private_key(config.keyfile)
    except ValueError as error:
        raise DeliveryUnavailable("chave do gateway indisponível") from error
    credential = base64.b64encode(b"recorder:" + key).decode()
    request = urllib.request.Request(config.endpoint, data=body, method="POST", headers={
        "Authorization": f"Basic {credential}",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "x-crm-instance": config.tenant,
        "x-recording-call-id": recording.call_id,
        "x-recording-call-start-time": f"{recording.started:.6f}",
        "x-recording-stream-start-time": f"{answered:.6f}",
        "x-recording-stream-end-time": f"{recording.ended:.6f}",
        "x-recording-file-format": "mp3",
        "x-recording-kind": "mixed",
        "x-recording-call-metadata": recording.details,
    })
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect).open(request, timeout=15) as response:
            if response.status != 204:
                raise DeliveryUnavailable(f"CRM respondeu HTTP {response.status}; aguardando recibo 204")
    except urllib.error.HTTPError as error:
        if error.code in (400, 413, 415):
            raise InvalidCapture(f"CRM recusou o arquivo com HTTP {error.code}") from error
        raise DeliveryUnavailable(f"CRM respondeu HTTP {error.code}") from error
    except urllib.error.URLError as error:
        raise DeliveryUnavailable("CRM temporariamente indisponível") from error


def fsync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


class Collector:
    def __init__(self, config):
        self.config = config
        self.metadata = private_directory(config.spool / "metadata")
        self.pcaps = private_directory(config.spool / "pcaps")
        self.cache = private_directory(config.spool / "converted")
        self.acknowledged = private_directory(config.spool / "delivered")
        self.quarantine = private_directory(config.spool / "quarantine")

    def capture_path(self, name):
        return self.pcaps / (name.removeprefix("rtpengine-meta-").removesuffix(".txt") + ".pcap")

    def conversion(self, recording, job):
        saved = self.cache / job
        if not saved.exists():
            with tempfile.TemporaryDirectory(dir=self.cache, prefix=".prepare-") as temp:
                stage = Path(temp) / "converted"
                stage.mkdir(mode=0o700)
                answered = render(recording.capture, stage / "mix.mp3", self.config.side_networks, self.config.match_destination)
                (stage / "answered").write_text(f"{answered:.6f}\n")
                for artifact in stage.iterdir():
                    with artifact.open("rb") as file:
                        os.fsync(file.fileno())
                fsync_directory(stage)
                stage.rename(saved)
                fsync_directory(self.cache)
        return float((saved / "answered").read_text().strip()), saved / "mix.mp3"

    def cleanup(self, receipt):
        self.capture_path(receipt.name).unlink(missing_ok=True)
        cached = self.cache / receipt.stem
        if cached.is_dir():
            shutil.rmtree(cached)
        fsync_directory(self.pcaps)
        fsync_directory(self.cache)
        receipt.unlink(missing_ok=True)
        fsync_directory(self.acknowledged)

    def scan(self):
        for receipt in self.acknowledged.iterdir():
            if METADATA_NAME.fullmatch(receipt.name) and receipt.is_file():
                self.cleanup(receipt)
        for item in sorted(self.metadata.glob("*.txt")):
            if not METADATA_NAME.fullmatch(item.name):
                continue
            tag = hashlib.sha256(item.name.encode()).hexdigest()[:12]
            try:
                recording = read_recording(item, self.capture_path(item.name), self.config)
                answered, audio = self.conversion(recording, item.stem)
                deliver(self.config, recording, answered, audio)
            except ValueError as error:
                item.rename(self.quarantine / item.name)
                print(f"{tag}: gravação preservada em quarentena ({error})", flush=True)
                continue
            receipt = self.acknowledged / item.name
            item.rename(receipt)
            fsync_directory(self.acknowledged)
            fsync_directory(self.metadata)
            self.cleanup(receipt)
            print(f"{tag}: gravação entregue ao CRM", flush=True)

    def run(self, once):
        with (self.config.spool / "collector.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for partial in self.cache.glob(".prepare-*"):
                if partial.is_dir() and not partial.is_symlink():
                    shutil.rmtree(partial)
            retry = 5
            while True:
                try:
                    self.scan()
                except (DeliveryUnavailable, OSError, subprocess.SubprocessError) as error:
                    detail = str(error) if isinstance(error, DeliveryUnavailable) else type(error).__name__
                    print(f"Gravações mantidas no spool ({detail}); nova tentativa em {retry}s", flush=True)
                    if once:
                        return 1
                    time.sleep(retry)
                    retry = min(retry * 2, 300)
                else:
                    if once:
                        return 0
                    retry = 5
                    time.sleep(2)


if __name__ == "__main__":
    os.umask(0o077)
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--config", required=True, type=Path)
    args.add_argument("--once", action="store_true")
    options = args.parse_args()
    raise SystemExit(Collector(Config.load(options.config)).run(options.once))
