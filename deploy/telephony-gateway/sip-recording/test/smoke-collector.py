import base64
import email
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Receiver(BaseHTTPRequestHandler):
    deliveries = []
    failed_calls = set()

    def log_message(self, *_args):
        pass

    def do_POST(self):
        assert self.path == "/api/internal/telephony/recordings"
        assert self.headers["Authorization"] == "Basic " + base64.b64encode(b"recorder:" + b"ab" * 32).decode()
        assert self.headers["x-crm-instance"] == "infotec"
        assert self.headers["x-recording-kind"] == "mixed"
        assert self.headers["x-recording-file-format"] == "mp3"
        call = self.headers["x-recording-call-id"]
        assert re.fullmatch(r"g33-(incoming|outgoing)@test", call)
        assert float(self.headers["x-recording-call-start-time"]) <= float(self.headers["x-recording-stream-start-time"])
        assert float(self.headers["x-recording-stream-start-time"]) <= float(self.headers["x-recording-stream-end-time"])
        body = self.rfile.read(int(self.headers["Content-Length"]))
        message = email.message_from_bytes(f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode() + body, policy=default)
        part, = message.iter_parts()
        assert part.get_param("name", header="content-disposition") == "ngfile"
        audio = part.get_payload(decode=True)
        assert audio.startswith(b"ID3")
        self.deliveries.append((call, self.headers["x-recording-call-start-time"], audio))
        if not self.failed_calls:
            self.failed_calls.add(call)
            self.send_response(503)
        else:
            self.send_response(204)
        self.end_headers()


os.umask(0o077)
spool = Path(sys.argv[1])
server = ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    with tempfile.TemporaryDirectory() as temp:
        key = Path(temp) / "auth"
        key.write_text("ab" * 32)
        config = Path(temp) / "collector.json"
        config.write_text(json.dumps({
            "spool": str(spool), "endpoint": f"http://127.0.0.1:{server.server_port}/api/internal/telephony/recordings",
            "tenant": "infotec", "extension": "1000", "key_file": str(key), "spool_timezone": "UTC",
            "peer_media": "127.0.0.2/32", "pbx_media": "127.0.0.3/32",
        }))
        command = [sys.executable, "/lab/userspace/collect.py", "--config", str(config), "--once"]
        assert len(list((spool / "metadata").glob("*.txt"))) == 2
        assert subprocess.run(command).returncode == 1
        assert len(list((spool / "metadata").glob("*.txt"))) == 2
        assert len(list((spool / "pcaps").glob("*.pcap"))) == 2
        assert len(list((spool / "converted").glob("*/mix.mp3"))) == 1

        subprocess.run(command, check=True)
        assert not list((spool / "metadata").glob("*.txt"))
        assert not list((spool / "pcaps").glob("*.pcap"))
        assert not list((spool / "converted").iterdir())
        assert len(Receiver.deliveries) == 3
        assert Receiver.deliveries[0] == Receiver.deliveries[1]
        assert Receiver.deliveries[1][0] != Receiver.deliveries[2][0]
        for index, (_, _, audio) in enumerate(Receiver.deliveries[1:]):
            mp3 = Path(temp) / f"{index}.mp3"
            mp3.write_bytes(audio)
            streams = json.loads(subprocess.check_output([
                "ffprobe", "-v", "error", "-show_streams", "-of", "json", str(mp3),
            ]))["streams"]
            assert streams[0]["channels"] == 2 and float(streams[0]["duration"]) > 0.2
            for channel in (0, 1):
                levels = subprocess.run([
                    "ffmpeg", "-hide_banner", "-i", str(mp3), "-af", f"pan=mono|c0=c{channel},volumedetect",
                    "-f", "null", "-",
                ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True).stderr
                assert float(re.search(r"mean_volume: ([\d.\-]+) dB", levels)[1]) > -55

        foreign = spool / "metadata" / "rtpengine-meta-g33-invalid-0011223344556677.txt"
        outside = Path(temp) / "outside.pcap"
        outside.write_text("não tocar")
        foreign.write_text(str(outside))
        subprocess.run(command, check=True)
        assert (spool / "quarantine" / foreign.name).exists()
        assert outside.read_text() == "não tocar"
        assert len(Receiver.deliveries) == 3
        print("G.711 PCMU e PCMA: MP3 estéreo, retenção em HTTP 503, reenvio idêntico após reinício e quarentena.")
finally:
    server.shutdown()
    server.server_close()
    thread.join()
