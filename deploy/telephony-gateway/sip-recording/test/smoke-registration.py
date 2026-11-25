from smoke_sip import headers, receive, send, udp

CONTACT_PEER = "<sip:1000@127.0.0.2:5060;rinstance=045467a7;transport=UDP>"
CONTACT_PROXY = "<sip:1000@127.0.0.1:5062;rinstance=045467a7;transport=UDP>"


def registration(station, aor, seq, authorization=None):
    uri = f"<sip:{aor}@127.0.0.3:5060>"
    fields = [f"Via: SIP/2.0/UDP 127.0.0.2:5060;branch=z9hG4bK-registration-{aor}-{seq}",
              f"From: {uri};tag=register-station", f"To: {uri}", f"Call-ID: g33-register-{aor}@test",
              f"CSeq: {seq} REGISTER", "Max-Forwards: 70", f"Contact: {CONTACT_PEER};expires=120"]
    if authorization:
        fields.append(f"Authorization: {authorization}")
    send(station, "REGISTER sip:127.0.0.3:5060 SIP/2.0", fields)


def reply(pbx, request, line, extra):
    preserved = [f"Via: {value}" for value in headers(request, "Via")]
    for name in ("From", "Call-ID", "CSeq"):
        preserved.append(f"{name}: {headers(request, name)[0]}")
    preserved.append(f"To: {headers(request, 'To')[0]};tag=registrar")
    send(pbx, line, [*preserved, *extra])


with udp("127.0.0.2", 5060) as station, udp("127.0.0.3", 5060) as pbx:
    registration(station, "5555", 1)
    receive(station, "SIP/2.0 403")
    registration(station, "1000", 1)
    forwarded = receive(pbx, "REGISTER ")
    assert headers(forwarded, "Contact") == [f"{CONTACT_PROXY};expires=120"]
    challenge = 'Digest realm="asterisk", nonce="012345"'
    reply(pbx, forwarded, "SIP/2.0 401 Unauthorized", [f"WWW-Authenticate: {challenge}"])
    assert headers(receive(station, "SIP/2.0 401"), "WWW-Authenticate") == [challenge]

    authorization = 'Digest username="1000", realm="asterisk", nonce="012345", response="fixture"'
    registration(station, "1000", 2, authorization)
    forwarded = receive(pbx, "REGISTER ")
    assert headers(forwarded, "Authorization") == [authorization]
    assert headers(forwarded, "Contact") == [f"{CONTACT_PROXY};expires=120"]
    reply(pbx, forwarded, "SIP/2.0 200 OK", [f"Contact: {CONTACT_PROXY};expires=90"])
    accepted = receive(station, "SIP/2.0 200")
    assert headers(accepted, "Contact") == [f"{CONTACT_PEER};expires=90"], accepted

    send(pbx, "OPTIONS sip:1000@127.0.0.1:5062 SIP/2.0",
         ["Via: SIP/2.0/UDP 127.0.0.3:5060;branch=z9hG4bK-qualify", "Max-Forwards: 70",
          "From: <sip:pbx@127.0.0.3>;tag=qualify", "To: <sip:1000@127.0.0.1:5062>",
          "Call-ID: g33-qualify@test", "CSeq: 1 OPTIONS"])
    expected_options = receive(station, "OPTIONS ").splitlines()[0]
    assert expected_options == "OPTIONS sip:1000@127.0.0.2:5060 SIP/2.0", expected_options

print("REGISTER isolado do ramal, desafio SIP, Contact restaurado, expiração preservada e OPTIONS.")
