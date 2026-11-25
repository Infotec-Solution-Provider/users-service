FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      kamailio kamailio-extra-modules kamailio-utils-modules rtpengine-daemon rtpengine-recording-daemon python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /lab
COPY kamailio.cfg peers.example.cfg test/run.sh test/smoke-sip.py ./
CMD ["/bin/sh", "/lab/run.sh"]
