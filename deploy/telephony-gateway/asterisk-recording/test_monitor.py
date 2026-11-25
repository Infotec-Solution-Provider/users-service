import json
import os
import tempfile
import unittest

from monitor import Monitor, parse_ami


class MonitorCases(unittest.TestCase):
    def run_case(self, direction, legacy):
        with tempfile.TemporaryDirectory() as spool:
            os.mkdir(os.path.join(spool, "pending"))
            channel = "SIP/2010-abcd1234"
            unique = "1795625140.500"
            prior = "/var/spool/asterisk/monitor/gravacoes/2026/11/25/call-{}.wav".format(unique)
            invocations = []

            def command(value):
                invocations.append(value)
                if value.startswith("core show"):
                    details = "UniqueID: " + unique + "\nSIPCALLID=test-2010@private.invalid\n"
                    return details + ("MIXMONITOR_FILENAME=" + prior + "\n" if legacy else "")
                return ""

            listener = Monitor(command=command, clock=lambda: 1795625140.0, spool=spool)
            wrong = dict(event="Dial", subevent="Begin", channel="SIP/2001-abcd1234", uniqueid=unique)
            listener.event(wrong)
            self.assertEqual(listener.dials, {})
            start = dict(event="Dial", subevent="Begin", channel=channel, uniqueid=unique, dialstring="1000")
            if direction == "incoming":
                start = dict(event="Dial", subevent="Begin", channel="SIP/2001-abcd1234",
                             destination=channel, destuniqueid=unique, calleridnum="1000")
            listener.event(start)
            self.assertEqual(invocations, [])
            bridge = dict(event="Bridge", bridgestate="Link", channel1=channel, uniqueid1=unique)
            listener.event(bridge)
            listener.event(bridge)
            self.assertEqual(len(invocations), 1 if legacy else 2)
            self.assertEqual(invocations[0], "core show channel " + channel)
            if not legacy:
                self.assertTrue(invocations[1].startswith("mixmonitor start " + channel + " "))
                self.assertTrue(invocations[1].endswith(".wav,b"))
            files = os.listdir(os.path.join(spool, "pending"))
            self.assertEqual(len(files), 1)
            with open(os.path.join(spool, "pending", files[0])) as saved:
                job = json.load(saved)
            self.assertEqual(job["sip_call_id"], "test-2010@private.invalid")
            self.assertEqual(job["extension"], "2010")
            self.assertEqual(job["direction"], direction)
            self.assertEqual(job["number"], "1000")
            self.assertEqual(job["legacy"], legacy)
            if legacy:
                self.assertEqual(job["file"], prior)
            listener.event(dict(event="Hangup", uniqueid=unique, channel=channel))
            self.assertEqual(listener.started, set())

    def test_reuses_outgoing_legacy_recording(self):
        self.run_case("outgoing", True)

    def test_attaches_once_to_answered_incoming_2010(self):
        self.run_case("incoming", False)

    def test_parses_manager_bridge(self):
        self.assertEqual(parse_ami(b"Event: Bridge\r\nBridgestate: Link\r\nUniqueid1: 1795625140.500"),
                         {"event": "Bridge", "bridgestate": "Link", "uniqueid1": "1795625140.500"})


if __name__ == "__main__":
    unittest.main()
