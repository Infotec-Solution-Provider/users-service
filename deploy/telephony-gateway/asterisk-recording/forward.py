#!/usr/bin/env python
"""Send closed WAV files using the dedicated SSH identity."""
from __future__ import print_function

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time

from common import CHANNEL, EXTENSION, JOB, MAX_WAV, ROOT, SIP_ID, UNIQUE, atomic_json, cli, safe_source

SSH = [
    "/usr/bin/timeout", "90", "/usr/bin/ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
    "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", "UserKnownHostsFile=/etc/inpulse-g33-central/known_hosts",
    "-i", "/etc/inpulse-g33-central/export.key", "inpulse@172.22.125.232",
]


def offset():
    before = time.time()
    answer = subprocess.check_output(SSH + ["clock"], stderr=subprocess.PIPE).strip()
    after = time.time()
    if not re.match(br"^[0-9]{10}\.[0-9]{6}$", answer) or not 0 <= after - before <= 8:
        raise IOError("Referencia de horario indisponivel")
    return round(float(answer) - (before + after) / 2)


def upload(metadata, audio):
    digest = hashlib.sha256()
    for chunk in iter(lambda: audio.read(131072), b""):
        digest.update(chunk)
    metadata["sha256"] = digest.hexdigest()
    audio.seek(0)
    process = subprocess.Popen(SSH + ["upload"], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        process.stdin.write(json.dumps(metadata, sort_keys=True).encode("ascii") + b"\n")
        for chunk in iter(lambda: audio.read(131072), b""):
            process.stdin.write(chunk)
        process.stdin.close()
        process.stdin = None
        response, _ = process.communicate()
        expected = ("OK " + metadata["sha256"]).encode("ascii")
        if process.returncode == 2 and response.strip() == b"INVALID":
            raise ValueError("WAV recusado pelo receptor")
        if process.returncode or response.strip() != expected:
            raise IOError("Recibo de entrega indisponivel")
    finally:
        if process.poll() is None:
            process.terminate()
            process.communicate()


def deliver_job(receipt, job, active):
    with open(receipt, "r") as stream:
        data = json.load(stream)
    if (data["id"] != job or data["extension"] != EXTENSION or not SIP_ID.match(data["sip_call_id"])
            or not CHANNEL.match(data["channel"]) or not UNIQUE.match(data["unique"])):
        raise ValueError("Identidade da captura invalida")
    if data["channel"] in active:
        return
    source = data["file"]
    if data["legacy"]:
        valid = safe_source(source, data["unique"])
    else:
        valid = source == os.path.join(ROOT, "audio", job + ".wav")
    if not valid:
        raise ValueError("Origem da captura invalida")
    if not os.path.exists(source):
        if time.time() - data["answered"] > 86400:
            raise ValueError("Arquivo de audio indisponivel")
        return
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), "rb") as audio:
        info = os.fstat(audio.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or not 80 < info.st_size <= MAX_WAV:
            raise ValueError("WAV fora dos limites de importacao")
        if time.time() - info.st_mtime < 3:
            return
        if "delivery" not in data:
            correction = offset()
            data["delivery"] = {
                "id": job, "extension": EXTENSION, "sip_call_id": data["sip_call_id"],
                "direction": data["direction"], "number": data["number"],
                "started": data["started"] + correction, "answered": data["answered"] + correction,
                "ended": max(data["answered"], info.st_mtime) + correction, "size": info.st_size,
            }
            atomic_json(receipt, data)
        if data["delivery"]["size"] != info.st_size:
            raise ValueError("Arquivo mudou apos o fim da chamada")
        upload(data["delivery"], audio)
    os.unlink(receipt)
    if not data["legacy"]:
        os.unlink(source)
    print(job + ": gravacao confirmada pelo CRM.")


def run():
    directory = os.path.join(ROOT, "pending")
    waiting = [name for name in os.listdir(directory) if name.endswith(".json") and JOB.match(name[:-5])]
    if not waiting:
        return
    listing = cli("core show channels concise")
    if "Unable to connect" in listing or "No such command" in listing:
        raise IOError("Asterisk indisponivel")
    active = {line.split("!", 1)[0] for line in listing.splitlines() if line.startswith("SIP/")}
    for name in sorted(waiting):
        receipt = os.path.join(directory, name)
        try:
            deliver_job(receipt, name[:-5], active)
        except ValueError:
            os.rename(receipt, os.path.join(ROOT, "quarantine", name))
            print(name[:-5] + ": gravacao preservada em quarentena.")


if __name__ == "__main__":
    os.umask(0o077)
    retry = 5
    while True:
        try:
            run()
        except (OSError, IOError, subprocess.CalledProcessError):
            print("Arquivos mantidos no spool. Nova tentativa em {}s.".format(retry))
            if len(sys.argv) > 1 and sys.argv[1] == "--once":
                raise SystemExit(1)
            time.sleep(retry)
            retry = min(300, retry * 2)
        else:
            if len(sys.argv) > 1 and sys.argv[1] == "--once":
                break
            retry = 5
            time.sleep(3)
