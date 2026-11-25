#!/bin/sh
set -eu
umask 077
export TZ=UTC
sed -e 's/192\.0\.2\.10/127.0.0.1/g' \
    -e 's/192\.0\.2\.20/127.0.0.2/g' \
    -e 's/192\.0\.2\.30/127.0.0.3/g' peers.example.cfg > peers.cfg
printf '%s\n' '#!define SIP_REGISTER_CONTACT "127.0.0.1:5062"' >> peers.cfg
kamailio -c -f /lab/kamailio.cfg
mkdir -m 700 /lab/spool
rtpengine --config-file=none --foreground --log-stderr --table=-1 \
    --interface=127.0.0.1 --listen-ng=127.0.0.1:7225 --port-min=34000 --port-max=34199 \
    --recording-dir=/lab/spool --recording-method=pcap --delete-delay=0 >/lab/rtpengine.log 2>&1 &
kamailio -DD -E -f /lab/kamailio.cfg >/lab/kamailio.log 2>&1 &
sleep 1
ln -s smoke-sip.py /lab/smoke_sip.py
python3 /lab/smoke-registration.py /lab/spool
if ! python3 /lab/smoke-sip.py /lab/spool; then
    tail -30 /lab/kamailio.log
    tail -30 /lab/rtpengine.log
    exit 1
fi
python3 /lab/smoke-collector.py /lab/spool
