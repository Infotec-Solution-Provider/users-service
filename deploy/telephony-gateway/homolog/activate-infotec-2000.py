import hashlib
import ipaddress
import json
import os
import pwd
import re
import socket
import subprocess
import tempfile
from pathlib import Path

RELEASE = Path(__file__).resolve().parent
BASE = Path("/etc/homolog-telephony")
UNIT = Path("/etc/systemd/system")
KAM = "homolog-telephony-kamailio.service"
RTP = "homolog-telephony-rtpengine.service"
COLLECTOR = "homolog-telephony-recording-2000.service"
SPOOL = Path("/var/lib/homolog-telephony-recording-2000")
BACKUP = Path("/var/lib/homolog-telephony-recording-2000-backup")
PROGRAM = Path("/usr/local/libexec/homolog-telephony-recording-2000")
DROP_IN = UNIT / (RTP + ".d") / "recording-2000.conf"
OWNER = "homolog-telephony"
os.umask(0o077)


def command(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, timeout=25)


def install(target, content, mode=0o644, uid=0, gid=0):
    fd, temporary = tempfile.mkstemp(dir=target.parent, prefix=".g33-")
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.chown(temporary, uid, gid)
        os.chmod(temporary, mode)
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def active_sessions():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as ng:
        ng.settimeout(4)
        ng.sendto(b"g33-idle d7:command4:liste", ("127.0.0.1", 7223))
        reply = ng.recv(4096)
    if not reply.startswith(b"g33-idle ") or b"6:result2:ok" not in reply:
        raise RuntimeError("O RTPEngine nao confirmou o estado das chamadas")
    return b"5:callsle" not in reply


def rendered(template):
    return (template.replace(b"/etc/kamailio/gateway-defs.cfg", b"/etc/homolog-telephony/gateway-defs.cfg")
            .replace(b'loadmodule "ctl.so"', b'loadmodule "ctl.so"\nmodparam("ctl", "binrpc", "unix:/run/homolog-telephony-kamailio/ctl")'))


def run():
    if os.geteuid() != 0 or socket.gethostname() != "srv733293":
        raise RuntimeError("Execute como root no srv733293")
    if not (RELEASE / "apps-ready").is_file():
        raise RuntimeError("As APIs de homologacao ainda nao foram preparadas")
    if (BACKUP / "active.json").exists():
        print("A gravacao ja foi ativada neste pacote.")
        return
    if active_sessions():
        raise RuntimeError("Ha chamadas no gateway de homologacao. Aguarde terminar e execute novamente.")
    actor = pwd.getpwnam(OWNER)
    kam = BASE / "kamailio.cfg"
    rtp = BASE / "rtpengine.conf"
    old_kam, old_rtp = kam.read_bytes(), rtp.read_bytes()
    original = (RELEASE / "kamailio.before.cfg").read_bytes()
    if rendered(original) != old_kam:
        raise RuntimeError("A configuracao atual do Kamailio mudou. A ativacao foi interrompida.")
    if re.search(br"(?m)^\s*recording-", old_rtp):
        raise RuntimeError("O RTPEngine ja tem uma configuracao de gravacao")
    template = (RELEASE / "kamailio.after.cfg").read_text().encode()
    candidate_kam = rendered(template.replace(b"#!KAMAILIO\n", b"#!KAMAILIO\n#!define GW_RECORDING\n", 1))
    candidate_rtp = old_rtp.rstrip() + ("\nrecording-dir = {}\nrecording-method = pcap\nrecording-format = raw\n".format(SPOOL)).encode()
    interfaces = re.search(br"(?m)^interface\s*=\s*pub/([0-9.]+);zt/([0-9.]+)\s*$", old_rtp)
    if not interfaces or interfaces.group(2) != b"172.22.125.232":
        raise RuntimeError("O perfil atual das interfaces de midia mudou")
    media = [str(ipaddress.IPv4Address(address.decode())) for address in interfaces.groups()]
    key = (RELEASE / "recording.key").read_bytes().strip()
    if not re.fullmatch(br"[a-f0-9]{64}", key):
        raise RuntimeError("Credencial do coletor invalida")
    if (UNIT / COLLECTOR).exists() or DROP_IN.exists() or (BASE / "recording-2000.json").exists():
        raise RuntimeError("Ja existe uma configuracao de gravacao para este ramal")

    BACKUP.mkdir(mode=0o700, exist_ok=True)
    install(BACKUP / "kamailio.cfg", old_kam, 0o600)
    install(BACKUP / "rtpengine.conf", old_rtp, 0o600)
    install(BACKUP / "kamailio.candidate.cfg", candidate_kam, 0o600)
    command("/usr/sbin/kamailio", "-c", "-f", str(BACKUP / "kamailio.candidate.cfg"))
    PROGRAM.mkdir(mode=0o755, exist_ok=True)
    os.chown(PROGRAM, 0, actor.pw_gid)
    os.chmod(PROGRAM, 0o750)
    DROP_IN.parent.mkdir(mode=0o755, exist_ok=True)
    for directory in (SPOOL, SPOOL / "pcaps", SPOOL / "metadata"):
        directory.mkdir(mode=0o700, exist_ok=True)
        os.chown(directory, actor.pw_uid, actor.pw_gid)
    for file in ("collect.py", "capture.py"):
        install(PROGRAM / file, (RELEASE / file).read_bytes())
    config = BASE / "recording-2000.json"
    keyfile = BASE / "recording-2000.key"
    collector_unit = UNIT / COLLECTOR
    collector = """[Unit]
Description=InPulse recording delivery for Infotec extension 2000
After=homolog-telephony-rtpengine.service

[Service]
User=homolog-telephony
Group=homolog-telephony
ExecStart=/usr/bin/python3 -u {program}/collect.py --config {config}
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths={spool}

[Install]
WantedBy=multi-user.target
""".format(program=PROGRAM, config=config, spool=SPOOL)
    if active_sessions():
        raise RuntimeError("Surgiu uma chamada no gateway. Aguarde terminar e execute novamente.")
    gateway_restarted = False
    try:
        install(config, json.dumps({
            "spool": str(SPOOL), "endpoint": "http://127.0.0.1:7102/api/internal/telephony/recordings",
            "tenant": "infotec", "extension": "2000", "key_file": str(keyfile), "spool_timezone": "Etc/UTC",
            "match_destination": True, "peer_media": media[0], "pbx_media": media[1],
        }).encode(), 0o640, 0, actor.pw_gid)
        install(keyfile, key + b"\n", 0o600, actor.pw_uid, actor.pw_gid)
        try:
            command("/usr/sbin/runuser", "-u", OWNER, "--", "/usr/bin/python3", "-B", "-c",
                    "from pathlib import Path; import sys; sys.path.insert(0, sys.argv[1]); "
                    "from collect import Config; Config.load(Path(sys.argv[2]))", str(PROGRAM), str(config))
        except subprocess.CalledProcessError as error:
            raise RuntimeError("O usuario do coletor nao conseguiu carregar o programa e a configuracao") from error
        if active_sessions():
            raise RuntimeError("Surgiu uma chamada no gateway. Aguarde terminar e execute novamente.")
        install(DROP_IN, ("[Service]\nReadWritePaths={}\nEnvironment=TZ=UTC\nUMask=0077\n".format(SPOOL)).encode())
        install(collector_unit, collector.encode())
        install(rtp, candidate_rtp, 0o640, 0, actor.pw_gid)
        install(kam, candidate_kam, 0o640, 0, actor.pw_gid)
        command("systemctl", "daemon-reload")
        gateway_restarted = True
        command("systemctl", "restart", RTP, KAM)
        command("/usr/bin/python3", "/usr/local/libexec/homolog-telephony-wait-media.py")
        command("systemctl", "enable", "--now", COLLECTOR)
        for unit in (RTP, KAM, COLLECTOR):
            command("systemctl", "is-active", "--quiet", unit)
        install(BACKUP / "active.json", json.dumps({"extension": 2000, "tenant": "infotec",
                "kamailio": hashlib.sha256(candidate_kam).hexdigest()}).encode(), 0o600)
        print("Gravacao do ramal 2000 ativa no gateway de homologacao.")
    except Exception as error:
        if isinstance(error, subprocess.CalledProcessError):
            print("Falha ao executar {}.".format(" ".join(error.cmd)), flush=True)
        subprocess.run(["journalctl", "-u", COLLECTOR, "--no-pager", "-n", "12"], timeout=8, check=False)
        subprocess.run(["systemctl", "disable", "--now", COLLECTOR], timeout=25, check=False)
        for target in (collector_unit, DROP_IN, config, keyfile):
            target.unlink(missing_ok=True)
        install(kam, old_kam, 0o640, 0, actor.pw_gid)
        install(rtp, old_rtp, 0o640, 0, actor.pw_gid)
        command("systemctl", "daemon-reload")
        if gateway_restarted:
            command("systemctl", "restart", RTP, KAM)
        raise


if __name__ == "__main__":
    try:
        run()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        raise SystemExit(str(error) if isinstance(error, RuntimeError) else type(error).__name__)
