import pathlib
import re
import socket
import struct
import sys
import time

gateway = ("127.0.0.1", 5062)
spool = pathlib.Path(sys.argv[1])


def udp(host, port):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((host, port))
    sock.settimeout(2)
    return sock


def address(sock):
    return "%s:%d" % sock.getsockname()


def headers(message, name):
    return re.findall(rf"^{name}: *([^\r\n]+)", message, re.MULTILINE | re.IGNORECASE)


def send(sock, first, fields, body=""):
    data = "\r\n".join([first, *fields, f"Content-Length: {len(body)}", "", body])
    sock.sendto(data.encode(), gateway)


def receive(sock, prefix):
    while True:
        data = sock.recv(8192).decode()
        if data.startswith(prefix):
            return data
        if data.startswith("SIP/2.0 ") and not data.startswith("SIP/2.0 100 "):
            raise AssertionError(data.splitlines()[0])


def sdp(sock, codec):
    host, port = sock.getsockname()
    name = {0: "PCMU", 8: "PCMA"}[codec]
    return "\r\n".join(["v=0", f"o=- 1 1 IN IP4 {host}", "s=Call",
                        f"c=IN IP4 {host}", "t=0 0", f"m=audio {port} RTP/AVP {codec}",
                        f"a=rtpmap:{codec} {name}/8000", ""])


def media_address(message, codec):
    return (
        re.search(r"^c=IN IP4 ([0-9.]+)", message, re.MULTILINE)[1],
        int(re.search(rf"^m=audio (\d+) RTP/AVP {codec}", message, re.MULTILINE)[1]),
    )


def call(first, second, from_user, to_user, label, accepted=True, codec=0):
    with udp(first, 5060) as uac, udp(second, 5060) as uas, udp(first, 40000) as tx, udp(second, 40000) as rx:
        ident = f"g33-{label}@test"
        origin = f"<sip:{from_user}@{address(uac)}>;tag=sender"
        target = f"<sip:{to_user}@{address(uas)}>"
        recipient = target + ";tag=answerer"
        via = f"Via: SIP/2.0/UDP {address(uac)};branch=z9hG4bK-{label};rport"
        fields = [via, f"From: {origin}", f"To: {target}", f"Call-ID: {ident}",
                  "CSeq: 1 INVITE", "Max-Forwards: 70", f"Contact: <sip:{from_user}@{address(uac)}>",
                  "Content-Type: application/sdp"]
        endpoint = "%s:%d" % gateway if label == "incoming" else address(uas)
        send(uac, f"INVITE sip:{to_user}@{endpoint} SIP/2.0", fields, sdp(tx, codec))
        if not accepted:
            receive(uac, "SIP/2.0 403")
            return
        invite = receive(uas, "INVITE ")
        assert invite.startswith(f"INVITE sip:{to_user}@{address(uas)} SIP/2.0")
        routes = headers(invite, "Record-Route")
        assert routes, "Record-Route ausente"
        answer = [f"Via: {value}" for value in headers(invite, "Via")]
        answer += [f"From: {origin}", f"To: {recipient}", f"Call-ID: {ident}", "CSeq: 1 INVITE",
                   f"Contact: <sip:{to_user}@{address(uas)}>", "Content-Type: application/sdp"]
        answer += [f"Record-Route: {value}" for value in routes]
        send(uas, "SIP/2.0 200 OK", answer, sdp(rx, codec))
        confirmed = receive(uac, "SIP/2.0 200")
        left, right = media_address(confirmed, codec), media_address(invite, codec)
        assert left[0] == right[0] == gateway[0] and left != right, (left, right)

        def dialog(method, sequence):
            return [f"Via: SIP/2.0/UDP {address(uac)};branch=z9hG4bK-{label}-{method}",
                    f"From: {origin}", f"To: {recipient}", f"Call-ID: {ident}", f"CSeq: {sequence} {method}",
                    "Max-Forwards: 70", *[f"Route: {value}" for value in reversed(routes)]]

        send(uac, f"ACK sip:{to_user}@{address(uas)} SIP/2.0", dialog("ACK", 1))
        receive(uas, "ACK ")

        for sequence in range(1, 17):
            for stream, dest, ssrc, sample in [(tx, left, 1515, b"a"), (rx, right, 2525, b"b")]:
                payload = struct.pack("!BBHII", 0x80, codec, sequence, 160 * sequence, ssrc) + sample * 160
                stream.sendto(payload, dest)
            time.sleep(0.02)
        assert tx.recv(2048)[-160:] == b"b" * 160
        assert rx.recv(2048)[-160:] == b"a" * 160
        assert not list((spool / "metadata").glob(f"*{label}*")), "captura finalizada antes do BYE"
        send(uac, f"BYE sip:{to_user}@{address(uas)} SIP/2.0", dialog("BYE", 2))
        receive(uas, "BYE ")
        for _ in range(50):
            captured = list((spool / "metadata").glob(f"*{label}*.txt"))
            if captured:
                break
            time.sleep(0.1)
        assert len(captured) == 1, captured
        metadata = captured[0].read_text()
        remote = to_user if label == "outgoing" else from_user
        assert f"direction:{label}|extension:1000|number:{remote}" in metadata, metadata
        capture = pathlib.Path(metadata.splitlines()[0]).read_bytes()
        assert b"a" * 160 in capture and b"b" * 160 in capture and len(capture) > 3000
        print(f"{label}: INVITE, ACK e BYE SIP, áudio em ambos os sentidos e arquivo PCAP encerrado")


if __name__ == "__main__":
    call("127.0.0.2", "127.0.0.3", "5555", "2000", "denied", accepted=False)
    call("127.0.0.2", "127.0.0.3", "1000", "2000", "outgoing")
    call("127.0.0.3", "127.0.0.2", "2000", "1000", "incoming", codec=8)
    assert len(list((spool / "metadata").glob("*.txt"))) == 2
