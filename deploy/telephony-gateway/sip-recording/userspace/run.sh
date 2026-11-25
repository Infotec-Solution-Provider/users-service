#!/bin/sh
set -eu
umask 077
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
cd "$RECORDING_CONFIG_DIRECTORY"
export TZ=UTC

case "$1" in
    media)
        exec /usr/bin/rtpengine --foreground --log-stderr --config-file "$PWD/rtpengine.conf"
        ;;
    collector)
        exec /usr/bin/python3 "$here/collect.py" --config "$PWD/collector.json"
        ;;
    sip)
        /usr/bin/python3 "$here/../../homolog/wait-media.py" 7225
        exec /usr/sbin/kamailio -DD -E -f "$PWD/kamailio.cfg"
        ;;
    *)
        exit 2
        ;;
esac
