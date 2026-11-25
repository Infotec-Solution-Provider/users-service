#!/usr/bin/env python
"""Attach or reuse MixMonitor only on answered SIP/2010 channels."""
from __future__ import print_function

import hashlib
import os
import re
import socket
import subprocess
import time

from common import CHANNEL, EXTENSION, NUMBER, ROOT, SIP_ID, UNIQUE, atomic_json, cli, safe_source


def parse_ami(message):
    message = message.decode("utf-8", "replace")
    return dict((key.lower(), value.strip()) for key, value in
                (line.split(":", 1) for line in message.splitlines() if ":" in line))


class Monitor(object):
    def __init__(self, command=cli, clock=time.time, spool=ROOT):
        self.command = command
        self.clock = clock
        self.spool = spool
        self.dials = {}
        self.started = set()

    def event(self, event):
        kind = event.get("event")
        if kind == "Dial" and event.get("subevent") == "Begin":
            caller = event.get("channel", "")
            destination = event.get("destination", "")
            if CHANNEL.match(caller):
                self.dial(caller, event.get("uniqueid", ""), "outgoing", event.get("dialstring", ""))
            elif CHANNEL.match(destination):
                self.dial(destination, event.get("destuniqueid", ""), "incoming", event.get("calleridnum", ""))
        elif kind == "Bridge" and event.get("bridgestate", "").lower() == "link":
            for side in ("1", "2"):
                channel = event.get("channel" + side, "")
                unique = event.get("uniqueid" + side, "")
                if CHANNEL.match(channel) and UNIQUE.match(unique):
                    self.bridge(channel, unique)
        elif kind == "Hangup":
            unique = event.get("uniqueid", "")
            self.dials.pop(unique, None)
            self.started.discard(unique)

    def dial(self, channel, unique, direction, number):
        if UNIQUE.match(unique) and unique not in self.started:
            self.dials[unique] = {
                "channel": channel, "unique": unique, "direction": direction,
                "number": number if NUMBER.match(number) else "", "started": self.clock(),
            }

    def bridge(self, channel, unique):
        pending = self.dials.get(unique)
        if not pending or pending["channel"] != channel or unique in self.started:
            return
        self.started.add(unique)
        details = self.command("core show channel " + channel)
        if not re.search(r"(?im)^\s*UniqueID:\s*" + re.escape(unique) + r"\s*$", details):
            return
        identity = re.search(r"(?m)^\s*SIPCALLID=([^\r\n]+)", details)
        if not identity or not SIP_ID.match(identity.group(1)):
            print(u"2010: Call-ID indisponivel. Audio nao enfileirado.")
            return
        job = hashlib.sha256((channel + ":" + unique).encode("ascii")).hexdigest()[:32]
        receipt = os.path.join(self.spool, "pending", job + ".json")
        if os.path.exists(receipt):
            return
        prior = re.search(r"(?m)^\s*MIXMONITOR_FILENAME=([^\r\n]+)", details)
        if prior and not safe_source(prior.group(1), unique):
            print("2010: monitor existente preservado. Caminho fora do escopo de importacao.")
            return
        if prior:
            filename = prior.group(1)
        else:
            filename = os.path.join(self.spool, "audio", job + ".wav")
        pending.update({"id": job, "sip_call_id": identity.group(1), "extension": EXTENSION,
                        "answered": self.clock(), "file": filename, "legacy": bool(prior)})
        atomic_json(receipt, pending)
        if not prior:
            output = self.command("mixmonitor start " + channel + " " + filename + ",b")
            if "No channel matching" in output:
                os.unlink(receipt)
                return
        print("2010: {} em {}.".format("arquivo existente" if prior else "captura dedicada", job))


def connect(monitor):
    with open("/etc/inpulse-g33-central/ami.key", "rb") as source:
        secret = source.read(80).strip()
    if not re.match(br"^[a-f0-9]{64}$", secret):
        raise ValueError("Credencial local invalida")
    connection = socket.create_connection(("127.0.0.1", 5038), 5)
    try:
        connection.sendall(b"Action: Login\r\nUsername: inpulse-g33-2010\r\nSecret: " + secret +
                           b"\r\nEvents: on\r\nActionID: g33-login\r\n\r\n")
        buffer = b""
        authorized = False
        last_message = time.time()
        while True:
            try:
                data = connection.recv(16384)
            except socket.timeout:
                if time.time() - last_message > 45:
                    raise
                connection.sendall(b"Action: Ping\r\nActionID: g33-ping\r\n\r\n")
                continue
            if not data:
                raise IOError("AMI desconectado")
            buffer += data
            if len(buffer) > 1024 * 1024:
                raise IOError("Mensagem AMI excedeu o limite")
            while b"\r\n\r\n" in buffer:
                raw, buffer = buffer.split(b"\r\n\r\n", 1)
                frame = parse_ami(raw)
                last_message = time.time()
                if frame.get("actionid") == "g33-login":
                    if frame.get("response") != "Success":
                        raise IOError("AMI recusou o login restrito")
                    authorized = True
                    print("AMI local conectado para o ramal 2010.")
                if authorized and "event" in frame:
                    try:
                        monitor.event(frame)
                    except (IOError, OSError, ValueError, subprocess.CalledProcessError):
                        print("2010: evento de gravacao nao pode ser processado.")
    finally:
        connection.close()


if __name__ == "__main__":
    os.umask(0o077)
    monitor = Monitor()
    while True:
        try:
            connect(monitor)
        except (IOError, ValueError):
            print("Conexao AMI indisponivel. Nova tentativa em 3 segundos.")
            time.sleep(3)
