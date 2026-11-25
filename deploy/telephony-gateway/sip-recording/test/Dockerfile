FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      kamailio kamailio-extra-modules kamailio-utils-modules rtpengine-daemon python3 ffmpeg \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /lab
COPY kamailio.cfg peers.example.cfg test/run.sh test/smoke-sip.py test/smoke-registration.py test/smoke-collector.py ./
COPY userspace/ userspace/
CMD ["/bin/sh", "/lab/run.sh"]
