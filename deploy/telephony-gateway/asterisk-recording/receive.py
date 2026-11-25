#!/usr/bin/env python3
"""Receive one scoped WAV over restricted SSH and forward it to the CRM."""

import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

ROOT = Path("/home/inpulse/g33-central-2010")
GATEWAY = Path("/home/inpulse/g33-automatic-recording-20261125-homolog")
WORKER = GATEWAY / "users/deploy/telephony-gateway/sip-recording/userspace"
sys.path.insert(0, str(WORKER))
from collect import Config, DeliveryUnavailable, InvalidCapture, Recording, deliver

MAX_WAV = 64 * 1024 * 1024
SOURCE = "172.22.75.124"
EXTENSION = "2010"


def receive(source, config, directory):
    header = source.readline(2048)
    if not header.endswith(b"\n"):
        raise ValueError("invalid envelope")
    data = json.loads(header)
    call_id = data["sip_call_id"]
    if (data["extension"] != EXTENSION or not re.fullmatch(r"[0-9a-f]{32}", data["id"])
            or not re.fullmatch(r"[A-Za-z0-9._@+%:!~*-]{1,255}", call_id)
            or data["direction"] not in ("incoming", "outgoing")
            or not re.fullmatch(r"(?:\+?[0-9]{1,32})?", data["number"])):
        raise ValueError("invalid call identity")
    started, answered, ended = (data[key] for key in ("started", "answered", "ended"))
    if not all(isinstance(x, (int, float)) and math.isfinite(x) for x in (started, answered, ended)):
        raise ValueError("invalid clock")
    if not started <= answered <= ended <= time.time() + 40 or ended - answered > 3650:
        raise ValueError("invalid time window")
    size, expected = data["size"], data["sha256"]
    if not isinstance(size, int) or not 80 < size <= MAX_WAV or not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError("invalid file")
    with tempfile.TemporaryDirectory(dir=directory, prefix="transfer-") as tmp:
        wav = Path(tmp) / "call.wav"
        hash_value = hashlib.sha256()
        with wav.open("xb") as output:
            remaining = size
            while remaining:
                chunk = source.read(min(remaining, 131072))
                if not chunk:
                    raise ValueError("incomplete file")
                output.write(chunk)
                hash_value.update(chunk)
                remaining -= len(chunk)
        if source.read(1) or not hash_value.hexdigest() == expected:
            raise ValueError("file integrity failure")
        with wave.open(str(wav)) as decoded:
            if (decoded.getnchannels() not in (1, 2) or decoded.getframerate() not in (8000, 16000)
                    or decoded.getsampwidth() != 2 or not 0 < decoded.getnframes() <= decoded.getframerate() * 3600):
                raise ValueError("unsupported WAV")
        mp3 = Path(tmp) / "call.mp3"
        subprocess.run(["/usr/bin/ffmpeg", "-nostdin", "-v", "error", "-xerror", "-f", "wav", "-i", str(wav),
                        "-c:a", "libmp3lame", "-ar", "16000", "-b:a", "32k", str(mp3)],
                       check=True, timeout=60, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        details = f"direction:{data['direction']}|extension:{EXTENSION}|number:{data['number']}"
        deliver(config, Recording(call_id, details, started, ended, wav), answered, mp3)
    return expected


if __name__ == "__main__":
    os.umask(0o077)
    if os.environ.get("SSH_CONNECTION", "").split(" ", 1)[0] != SOURCE:
        raise SystemExit("Source not allowed")
    operation = os.environ.get("SSH_ORIGINAL_COMMAND")
    if operation == "clock":
        print(f"{time.time():.6f}")
    elif operation == "upload":
        try:
            config = Config.load(GATEWAY / "config/collector.json")
            if config.tenant != "infotec" or config.extension != EXTENSION:
                raise ValueError("unexpected destination")
        except (OSError, ValueError, KeyError, TypeError):
            raise SystemExit("Delivery not confirmed")
        try:
            receipt = receive(sys.stdin.buffer, config, ROOT)
        except (InvalidCapture, ValueError, KeyError, TypeError, EOFError, wave.Error,
                subprocess.CalledProcessError):
            print("INVALID")
            raise SystemExit(2)
        except (DeliveryUnavailable, OSError, subprocess.TimeoutExpired):
            raise SystemExit("Delivery not confirmed")
        print(f"OK {receipt}")
    else:
        raise SystemExit("Operation not allowed")
