"""Common helpers for Asterisk 1.8 on Debian with Python 2.7."""
from __future__ import print_function

import json
import os
import re
import subprocess
import tempfile

ROOT = "/var/lib/inpulse-g33-central"
EXTENSION = "2010"
CHANNEL = re.compile(r"^SIP/2010-[a-f0-9]{8,16}$", re.I)
UNIQUE = re.compile(r"^[0-9]{8,12}\.[0-9]{1,16}$")
SIP_ID = re.compile(r"^[A-Za-z0-9._@+%:!~*-]{1,255}$")
JOB = re.compile(r"^[a-f0-9]{32}$")
NUMBER = re.compile(r"^\+?[0-9]{1,32}$")
LEGACY = "/var/spool/asterisk/monitor/gravacoes"
MAX_WAV = 64 * 1024 * 1024


def cli(command):
    control = ["/usr/bin/timeout", "3", "/usr/sbin/asterisk", "-n", "-rx", command]
    return subprocess.check_output(control, stderr=subprocess.PIPE).decode("utf-8", "replace")


def atomic_json(path, data):
    fd, staged = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".state-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(json.dumps(data, sort_keys=True).encode("ascii") + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.rename(staged, path)
    finally:
        if os.path.exists(staged):
            os.unlink(staged)


def safe_source(filename, unique):
    if not os.path.isabs(filename) or not UNIQUE.match(unique):
        return False
    real = os.path.realpath(filename)
    return (real == filename and real.startswith(LEGACY + "/")
            and os.path.basename(real) == "call-" + unique + ".wav")
