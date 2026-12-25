"""Golden packet and async ordering tests; no Bluetooth hardware is accessed."""

import struct
import asyncio
import unittest
from unittest.mock import patch
from yow_bridge.models.protocol import (
    Decoder,
    SerialDecoder,
    Frame,
    ProtocolError,
    encode,
    tlv,
    serial_packet,
)
from yow_bridge.models.session import ScaleSession, hostname


class FramingTests(unittest.TestCase):
    def test_ble_discovery_filters_unnamed_neighbours(self):
        from yow_bridge.transports.ble import SERVICE, IDENTITY_SERVICE, scale_candidate

        self.assertFalse(scale_candidate(None, []))
        self.assertFalse(scale_candidate("Headphones", []))
        self.assertTrue(scale_candidate(None, [SERVICE.upper()]))
        self.assertTrue(scale_candidate(None, [IDENTITY_SERVICE.upper()]))
        self.assertTrue(scale_candidate("Body BC", []))

    def test_golden_probe_and_fragmentation(self):
        packet = encode(0x101, tlv(0x12A, b"\x01\x01\x00\x00\x00\x01"))
        self.assertEqual(packet.hex(), "010101000a012a0006010100000001")
        for split in range(len(packet) + 1):
            decoder = Decoder()
            self.assertEqual(
                decoder.feed(packet[:split]) + decoder.feed(packet[split:]),
                [Frame(0x101, tlv(0x12A, b"\x01\x01\x00\x00\x00\x01"))],
            )
        serial = SerialDecoder()
        stream = (
            b"\x01\x00"
            + serial_packet(packet[:7])
            + serial_packet(packet[7:] + encode(0x113))
        )
        result = []
        for byte in stream:
            result.extend(serial.feed(bytes([byte])))
        self.assertEqual([f.command for f in result], [0x101, 0x113])

    def test_bounds_and_tlvs(self):
        with self.assertRaises(ProtocolError):
            Decoder().feed(b"\x01\x01\x01\xff\xff")
        with self.assertRaises(ProtocolError):
            list(Frame(1, b"\x00\x01\x00\x05a").tlvs())
        with self.assertRaises(ProtocolError):
            Frame(1, tlv(1) + tlv(1)).value(1)
        with self.assertRaises(ProtocolError):
            SerialDecoder().feed(b"\x01\x01\xff\xff")

    def test_hostname_limits(self):
        self.assertEqual(hostname("SCALES.example.com", 48), "scales.example.com")
        self.assertEqual(hostname("192.168.1.12", 48), "192.168.1.12")
        for name in (
            "https://example.com",
            "example.com:80",
            "a..com",
            "-bad.com",
            "withings.net",
            "scalews.withings.net",
            "999.1.1.1",
            "a" * 49,
        ):
            with self.subTest(name=name), self.assertRaises(ValueError):
                hostname(name, 48)


def probe(model, *, name=None, secret="0123456789abcdef", boot=None, firmware=None, hardware=0xFFFFFF):
    def text(s):
        return bytes([len(s.encode())]) + s.encode()

    value = (
        b"\x00" * 4
        + text(name if name is not None else "Body" if model == "WBS06" else "WS-30")
        + text("02:00:00:00:00:06")
        + text(secret)
        + struct.pack(">I", hardware)
        + text("test")
        + struct.pack(
            ">III",
            boot if boot is not None else 4 if model == "WBS06" else 15,
            firmware if firmware is not None else 126 if model == "WBS06" else 101,
            0xFFFFFF,
        )
    )
    return Frame(0x101, tlv(0x101, value))


class MockTransport:
    max_write = 512

    def __init__(self, model):
        self.model = model
        self.session = ScaleSession(model, self)
        self.sent = []
        self.ota = False
        self.total = 0
        self.count = 0
        self.size = 0

    async def write(self, packet):
        self.sent.append(packet)
        if packet == b"\x01\x00":
            self.session.receive(packet)
            return
        data = packet[4:] if self.model == "WBS03" else packet
        if self.ota:
            self.total += len(data)
            self.count += 1
            if self.count % getattr(self, "ota_window", 15 if getattr(self, "wpp_profile", None) == "WBS13" else 3) == 0:
                self.reply(encode(0x402))
            if self.total == self.size:
                self.reply(encode(0x403))
            return
        frame = Decoder().feed(data)[0]
        if frame.command == 0x101:
            result = probe(self.model)
            self.reply(encode(result.command, result.payload))
        elif frame.command == 0x155:
            payload = tlv(0x990, struct.pack(">H", 182))
            if getattr(self, "wpp_profile", None) == "WBS13":
                payload = tlv(0x990, struct.pack(">H", 512)) + tlv(0x992, struct.pack(">H", 182))
            self.reply(encode(0x155, payload))
        elif frame.command == 0x401:
            self.size = struct.unpack(">I", frame.value(0x401)[1:])[0]
            self.ota = True
            window = getattr(self, "ota_window", 15 if getattr(self, "wpp_profile", None) == "WBS13" else 3)
            self.reply(encode(0x401, b"\x00" + struct.pack(">HB", getattr(self, "ota_packet_size", 64), window)))
        else:
            self.reply(encode(frame.command))

    def reply(self, packet):
        data = serial_packet(packet) if self.model == "WBS03" else packet
        # Reentrant receive during write, as on the real IOBluetooth path.
        for i in range(0, len(data), 3):
            self.session.receive(data[i : i + 3])

    async def disconnect(self):
        self.session.disconnected()


class SessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_wbs06_551_ble_requires_classic_before_erase(self):
        transport = MockTransport("WBS06")
        transport.max_write = 132
        with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=551)):
            identity = await transport.session.probe()
        self.assertTrue(identity["supported"])
        self.assertEqual(identity["transport"], "ble")
        self.assertIn("Scan Classic", identity["connectionWarning"])
        self.assertFalse(identity["capabilities"]["ota"])
        self.assertEqual(transport.session.mtu, 20)
        for key in ("serverWrite", "wifiWrite", "wifiRead", "completeSetup", "setTime", "enrollment"):
            self.assertFalse(identity["capabilities"][key])
        with self.assertRaisesRegex(ProtocolError, "requires Classic Bluetooth"):
            await transport.session.install(bytes(300), lambda *p: None)
        self.assertEqual([Decoder().feed(p)[0].command for p in transport.sent], [0x101])
        self.assertFalse(transport.session.ota_started)

    async def test_wbs06_551_classic_probe_and_ota(self):
        # Classic discovery starts with a generic candidate. The identity must
        # normalize Body/boot-4 to WBS06 without switching framing to BLE.
        for remainder, limit in ((0, 516), (7, 1018)):
            with self.subTest(remainder=remainder, limit=limit):
                transport = MockTransport("WBS03")
                transport.max_write = limit
                transport.ota_packet_size, transport.ota_window = 512, 4
                with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=551)):
                    for _ in range(2):
                        identity = await transport.session.probe()
                        self.assertEqual(identity["model"], "WBS06")
                        self.assertEqual(identity["transport"], "classic")
                        self.assertTrue(identity["capabilities"]["ota"])
                        self.assertIsNone(identity["connectionWarning"])
                        self.assertEqual(transport.session.mtu, 512)
                self.assertEqual([Decoder().feed(p[4:])[0].command
                                  for p in transport.sent if p != b"\x01\x00"], [0x101, 0x101])
                before = len(transport.sent)
                image = (bytes(range(256)) * 9)[:512 * 4 + remainder]
                progress = []
                result = await transport.session.install(image, lambda *p: progress.append(p))
                self.assertTrue(result["transferred"])
                packets = transport.sent[before + 1:]  # Skip framed START.
                self.assertEqual(b"".join(p[4:] for p in packets), image)
                self.assertTrue(all(len(p) == 516 for p in packets[:-1]))
                self.assertEqual(progress[-1], ("transfer_complete", len(image), len(image)))

    async def test_wbs06_551_classic_rejects_unreviewed_ota_limits(self):
        for offered, window, limit in ((126, 15, 1018), (252, 4, 1018), (512, 15, 1018),
                                       (513, 4, 1018)):
            transport = MockTransport("WBS03")
            transport.max_write = limit
            transport.ota_packet_size, transport.ota_window = offered, window
            with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=551)):
                await transport.session.probe()
            with self.assertRaisesRegex(ProtocolError, "packet|window|MTU"):
                await transport.session.install(bytes(300), lambda *p: None)
            self.assertEqual(transport.total, 0)
            self.assertTrue(transport.session.ota_started)

    async def test_wbs06_551_classic_rejects_insufficient_mtu_before_erase(self):
        for limit in (512, 515):
            with self.subTest(limit=limit):
                transport = MockTransport("WBS03")
                transport.max_write = limit
                transport.ota_packet_size, transport.ota_window = 512, 4
                with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=551)):
                    await transport.session.probe()
                before = list(transport.sent)
                progress = []
                with self.assertRaisesRegex(ProtocolError, "RFCOMM MTU"):
                    await transport.session.install(bytes(600), lambda *p: progress.append(p))
                self.assertEqual(transport.sent, before)  # No START or data writes.
                self.assertFalse(transport.session.ota_started)
                self.assertFalse(transport.ota)
                self.assertEqual(progress, [])

    async def test_wbs06_other_versions_use_ble(self):
        for version in (127, 1181, 552):
            transport = MockTransport("WBS03")
            with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=version)):
                identity = await transport.session.probe()
            self.assertTrue(identity["supported"])
            self.assertEqual(identity["transport"], "classic")
            self.assertFalse(identity["capabilities"]["ota"])
            self.assertIn("Scan BLE", identity["connectionWarning"])
            with self.assertRaisesRegex(ProtocolError, "Scan BLE"):
                await transport.session.install(bytes(300), lambda *p: None)
            self.assertEqual(len(transport.sent), 2)  # Reset + probe only.

    async def test_wbs06_551_does_not_bypass_identity_checks(self):
        for model in ("WBS06", "WBS03"):
            for changes in ({"boot": 3}, {"hardware": 1}, {"name": "Another Scale"}):
                transport = MockTransport(model)
                with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=551, **changes)):
                    identity = await transport.session.probe()
                self.assertFalse(identity["capabilities"]["ota"])
                with self.assertRaises(ProtocolError):
                    await transport.session.install(bytes(300), lambda *p: None)
                self.assertEqual(len(transport.sent), 2 if model == "WBS03" else 1)

    async def test_application_classic_scan_normalizes_body(self):
        import tempfile
        from types import SimpleNamespace
        from yow_bridge.application import Application

        with tempfile.TemporaryDirectory() as directory:
            app = Application(directory)
            transport = MockTransport("WBS03")
            transport.max_write = 1018

            async def scan(seconds, found):
                found(dict(deviceId="classic-body", name="Body BC", modelCandidate="WBS03", presence="seen"))

            async def connect(device_id, receive, disconnected):
                transport.session = app.session
                return transport

            with patch("yow_bridge.application.backend", return_value=SimpleNamespace(scan=scan, connect=connect)):
                await app.execute(dict(name="device.scan.start", parameters=dict(model="WBS03", durationSeconds=1)))
            await app.execute(dict(name="device.connect", parameters={}, deviceId="classic-body"))
            with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=551)):
                identity = await app.execute(dict(name="device.probe", parameters={}))
            self.assertEqual(identity["model"], "WBS06")
            self.assertEqual(identity["transport"], "classic")
            self.assertTrue(identity["capabilities"]["ota"])
            self.assertEqual(app.snapshot()["device"]["transport"], "classic")

    async def test_modern_wbs06_mtu_failure_is_not_a_legacy_fallback(self):
        class RejectMTU(MockTransport):
            async def write(self, packet):
                if Decoder().feed(packet)[0].command == 0x155:
                    self.sent.append(packet)
                    self.reply(encode(0x100, tlv(0x110, struct.pack(">Hi", 0x155, -3))))
                    return
                await super().write(packet)

        for version in (552, 1181, 127):
            transport = RejectMTU("WBS06")
            with patch(__name__ + ".probe", return_value=probe("WBS06", firmware=version)):
                with self.assertRaisesRegex(ProtocolError, "rejected command 0x155"):
                    await transport.session.probe()
            self.assertIsNone(transport.session.identity)

    async def test_wbs05_stock_and_candidate_probe_and_ota(self):
        for version in (1651, 100):
            with self.subTest(version=version):
                transport = MockTransport("WBS06")
                transport.identity_only = True
                transport.wpp_profile = "WBS05"
                frame = probe("WBS06", name="Body+", boot=6, firmware=version)
                with patch(__name__ + ".probe", return_value=frame):
                    identity = await transport.session.probe()
                self.assertEqual(identity["model"], "WBS05")
                self.assertTrue(identity["supported"])
                self.assertNotIn("secret", identity)
                caps = identity["capabilities"]
                self.assertTrue(caps["ota"])
                self.assertEqual(caps["serverWrite"], version == 100)
                self.assertEqual(caps["serverTransports"], ["http", "https"] if version == 100 else [])
                self.assertEqual(caps["hostnameMaxBytes"], 48)
                self.assertTrue(caps["enrollment"])
                self.assertFalse(caps["vendorFirmwareOfferRead"])
                record = transport.session.export("Body+")
                self.assertEqual(record["model"], "WBS05")
                self.assertEqual(record["firmware_version"], version)
                self.assertEqual(record["session_secret"], "0123456789abcdef")
                progress = []
                result = await transport.session.install(bytes(1200), lambda *p: progress.append(p))
                self.assertTrue(result["transferred"])
                self.assertEqual(progress[-1], ("transfer_complete", 1200, 1200))

    async def test_wbs05_classic_probe_and_ota(self):
        for version in (1651, 100):
            with self.subTest(version=version):
                transport = MockTransport("WBS03")
                transport.max_write = 516
                transport.ota_packet_size, transport.ota_window = 512, 4
                frame = probe("WBS05", name="Body+", boot=6, firmware=version)
                with patch(__name__ + ".probe", return_value=frame):
                    identity = await transport.session.probe()
                self.assertEqual(identity["model"], "WBS05")
                self.assertEqual(identity["transport"], "classic")
                self.assertTrue(identity["supported"])
                self.assertIsNone(identity["connectionWarning"])
                self.assertEqual(transport.session.mtu, 512)
                caps = identity["capabilities"]
                self.assertTrue(caps["ota"])
                self.assertEqual(caps["serverWrite"], version == 100)
                self.assertTrue(caps["wifiWrite"])
                self.assertTrue(caps["enrollment"])
                self.assertEqual(
                    [Decoder().feed(p[4:])[0].command for p in transport.sent if p != b"\x01\x00"],
                    [0x101],
                )
                before = len(transport.sent)
                image = (bytes(range(256)) * 9)[:512 * 4 + 7]
                progress = []
                result = await transport.session.install(image, lambda *p: progress.append(p))
                self.assertTrue(result["transferred"])
                packets = transport.sent[before + 1:]  # Skip framed START.
                self.assertEqual(b"".join(p[4:] for p in packets), image)
                self.assertTrue(all(len(p) == 516 for p in packets[:-1]))
                self.assertEqual(progress[-1], ("transfer_complete", len(image), len(image)))

    async def test_wbs05_classic_rejects_insufficient_mtu_before_erase(self):
        transport = MockTransport("WBS03")
        transport.max_write = 515
        frame = probe("WBS05", name="Body+", boot=6, firmware=1651)
        with patch(__name__ + ".probe", return_value=frame):
            await transport.session.probe()
        before = list(transport.sent)
        with self.assertRaisesRegex(ProtocolError, "RFCOMM MTU"):
            await transport.session.install(bytes(1200), lambda *p: None)
        self.assertEqual(transport.sent, before)
        self.assertFalse(transport.session.ota_started)

    async def test_wbs05_requires_matching_service_identity_and_reviewed_version(self):
        for changes in (
            {"name": "Body"}, {"boot": 4}, {"hardware": 1},
            {"profile": "WBS04"}, {"firmware": 1511}, {"firmware": 1652},
        ):
            with self.subTest(changes=changes):
                options = dict(name="Body+", boot=6, firmware=1651)
                options.update({k: v for k, v in changes.items() if k != "profile"})
                transport = MockTransport("WBS05")
                transport.identity_only = True
                transport.wpp_profile = changes.get("profile", "WBS05")
                frame = probe("WBS05", **options)
                with patch(__name__ + ".probe", return_value=frame):
                    identity = await transport.session.probe()
                self.assertFalse(identity["capabilities"]["ota"])
                packets = list(transport.sent)
                with self.assertRaises(ProtocolError):
                    await transport.session.install(bytes(1200), lambda *args: None)
                self.assertEqual(transport.sent, packets)

    async def test_wbs05s_requires_matching_service_identity_and_reviewed_version(self):
        # Each change alone must leave OTA and server writes off: a wrong name,
        # bootloader or hardware; the other Body+ revision's service (WBS05's
        # boot 6 identity on …-000d-…, or this boot 8 identity on WBS05's
        # …-0005-…); or a firmware outside the reviewed set.
        for changes in (
            {"name": "Body"}, {"boot": 6}, {"boot": 4}, {"hardware": 1},
            {"profile": "WBS05"}, {"profile": "WBS04"},
            {"boot": 6, "profile": "WBS05S"},
            {"firmware": 170}, {"firmware": 172}, {"firmware": 1651},
        ):
            with self.subTest(changes=changes):
                options = dict(name="Body+", boot=8, firmware=171)
                options.update({k: v for k, v in changes.items() if k != "profile"})
                transport = MockTransport("WBS06")  # scanner's BLE candidate
                transport.identity_only = True
                transport.wpp_profile = changes.get("profile", "WBS05S")
                frame = probe("WBS06", **options)
                with patch(__name__ + ".probe", return_value=frame):
                    identity = await transport.session.probe()
                caps = identity["capabilities"]
                self.assertFalse(caps["ota"])
                self.assertFalse(caps["serverWrite"])
                packets = list(transport.sent)
                with self.assertRaises(ProtocolError):
                    await transport.session.install(bytes(1200), lambda *args: None)
                with self.assertRaises(ProtocolError):
                    await transport.session.set_server("scale.example.net", "https")
                self.assertEqual(transport.sent, packets)

    async def test_wbs05s_stock_is_recognised_and_flashable(self):
        # The later Body+ (bootloader 8, firmware 171) on its own …-000d-…
        # UUID pair has a reviewed patch set, so stock 171 is a known OTA source.
        # Stock has no owner command (WPP 0x170), so server config stays off while
        # OTA, Wi-Fi and setup work, mirroring WBS04 stock.
        transport = MockTransport("WBS06")  # scanner's BLE candidate
        transport.identity_only = True
        transport.wpp_profile = "WBS05S"
        frame = probe("WBS06", name="Body+", boot=8, firmware=171)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS05S")
        self.assertEqual(identity["firmwareVersion"], 171)
        self.assertEqual(identity["bootloaderVersion"], 8)
        self.assertTrue(identity["supported"])
        caps = identity["capabilities"]
        self.assertTrue(caps["ota"])  # stock 171 may be flashed
        self.assertTrue(caps["wifiWrite"])
        self.assertTrue(caps["completeSetup"])
        self.assertFalse(caps["serverRead"])
        self.assertFalse(caps["serverWrite"])  # needs the YOW v100 owner command
        self.assertEqual(caps["serverTransports"], [])
        self.assertNotIn("serverTransportDefault", caps)
        # A supported identity negotiates MTU (0x155) after the 0x101 probe.
        self.assertEqual(len(transport.sent), 2)
        # Server config stays blocked even though the scale is flashable.
        with self.assertRaises(ProtocolError):
            await transport.session.set_server("scale.example.net", "https")

    async def test_wbs05s_yow_firmware_enables_server_config(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS05S"
        frame = probe("WBS06", name="Body+", boot=8, firmware=100)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS05S")
        caps = identity["capabilities"]
        for key in ("ota", "serverRead", "serverWrite", "wifiWrite", "completeSetup"):
            self.assertTrue(caps[key], key)
        self.assertEqual(caps["serverTransports"], ["http", "https"])
        self.assertNotIn("serverTransportDefault", caps)
        self.assertEqual(caps["hostnameMaxBytes"], 48)

    async def test_wbs05s_ota_install_streams_reviewed_frames(self):
        # WBS05S has no OTA transport of its own: it rides the shared WPP OTA
        # flow (START 0x401 with a destination byte + length, 0x402 window acks,
        # 0x403 complete) that WBS06/WBS05 use. This locks that install() for a
        # WBS05S scale emits exactly that sequence. It uses a mock transport and
        # says nothing about how a particular scale answers.
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS05S"
        frame = probe("WBS06", name="Body+", boot=8, firmware=171)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertTrue(identity["capabilities"]["ota"])
        before = len(transport.sent)  # 0x101 probe + 0x155 MTU exchange
        self.assertEqual(before, 2)

        image = bytes(range(256)) * 7 + b"\xa5" * 40  # 1832 B, not chunk-aligned
        progress = []
        result = await transport.session.install(image, lambda *p: progress.append(p))

        self.assertTrue(result["transferred"])
        self.assertFalse(result["runningFirmwareConfirmed"])
        self.assertTrue(transport.session.ota_started)
        self.assertEqual(progress[0], ("starting", 0, len(image)))
        self.assertEqual(progress[-1], ("transfer_complete", len(image), len(image)))
        # START carries destination byte 0x00 (updater selects the slot) and a
        # big-endian length — never a raw slot address.
        self.assertEqual(
            transport.sent[before],
            encode(0x401, tlv(0x401, b"\x00" + struct.pack(">I", len(image)))),
        )
        # Payload honours the negotiated packet size (mock offers 64) and
        # reassembles to the exact image, with a short final chunk.
        chunks = transport.sent[before + 1:]
        self.assertTrue(all(1 <= len(c) <= 64 for c in chunks))
        self.assertEqual(max(len(c) for c in chunks), 64)
        self.assertEqual(len(chunks[-1]), len(image) % 64)
        self.assertEqual(b"".join(chunks), image)
        self.assertEqual(transport.total, len(image))

    async def test_wbs13_stock_identity_enables_only_update(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS13"
        frame = probe("WBS06", name="Body Smart", secret="", boot=2, firmware=1311)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS13")
        self.assertTrue(identity["supported"])
        self.assertFalse(identity["secretAvailable"])
        caps = identity["capabilities"]
        self.assertTrue(caps["ota"])
        self.assertNotIn("experimental", caps)
        for key in ("serverWrite", "wifiWrite", "completeSetup", "setTime", "enrollment"):
            self.assertFalse(caps[key])
        self.assertEqual(len(transport.sent), 2)  # Identity and read-only MTU.
        for operation in (
            lambda: transport.session.complete_setup(),
            lambda: transport.session.connect_wifi("Example", "password123"),
            lambda: transport.session.set_server("example.net", "https"),
            lambda: transport.session.set_time(1793000000, 3600, 1800000000, 7200),
        ):
            with self.assertRaises(ProtocolError):
                await operation()
        self.assertEqual(len(transport.sent), 2)
        with self.assertRaises(ProtocolError):
            transport.session.export("Example")
        # The mock verifies byte delivery, batching, and fragmented replies;
        # the firmware ARM harness separately checks stock handlers' formats.
        progress = []
        result = await transport.session.install(bytes(1200), lambda *p: progress.append(p))
        self.assertTrue(result["transferred"])
        self.assertEqual(progress[-1], ("transfer_complete", 1200, 1200))

    async def test_wbs04_stock_is_recognised_and_flashable_only(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS04"
        frame = probe("WBS06", name="Body Cardio", boot=12, firmware=2231)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS04")
        self.assertTrue(identity["supported"])
        caps = identity["capabilities"]
        self.assertTrue(caps["ota"])  # stock 2231 may be flashed
        # Like WBS06: Wi-Fi/setup/import work on stock; server config does not.
        self.assertTrue(caps["wifiWrite"])
        self.assertTrue(caps["completeSetup"])
        self.assertFalse(caps["serverWrite"])
        self.assertEqual(caps["serverTransports"], [])

    async def test_wbs04_yow_firmware_enables_server_config(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS04"
        frame = probe("WBS06", name="Body Cardio", boot=12, firmware=100)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS04")
        self.assertTrue(identity["supported"])
        caps = identity["capabilities"]
        for key in ("ota", "serverWrite", "wifiWrite", "completeSetup"):
            self.assertTrue(caps[key])
        self.assertEqual(caps["hostnameMaxBytes"], 48)
        # v100 is the HTTP-only image; its owner handler rejects https.
        self.assertEqual(caps["serverTransports"], ["http"])

    async def test_wbs04_identity_on_wbs05_service_cannot_enable_writes(self):
        transport = MockTransport("WBS04")
        transport.identity_only = True
        transport.wpp_profile = "WBS05"
        frame = probe("WBS06", name="Body Cardio", boot=12, firmware=100)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertFalse(identity["supported"])
        for key in ("ota", "serverWrite", "wifiWrite", "completeSetup"):
            self.assertFalse(identity["capabilities"][key], key)
        read_only_packets = list(transport.sent)
        for operation in (
            lambda: transport.session.set_server("scale.example.net", "http"),
            lambda: transport.session.connect_wifi("Example", "password123"),
            lambda: transport.session.complete_setup(),
            lambda: transport.session.set_time(1793000000, 3600, 1800000000, 7200),
            lambda: transport.session.install(bytes(1200), lambda *args: None),
        ):
            with self.assertRaises(ProtocolError):
                await operation()
        self.assertEqual(transport.sent, read_only_packets)

    async def test_wbs04_v101_advertises_https(self):
        for version in (101, 102):
            transport = MockTransport("WBS06")
            transport.identity_only = True
            transport.wpp_profile = "WBS04"
            frame = probe("WBS06", name="Body Cardio", boot=12, firmware=version)
            with patch(__name__ + ".probe", return_value=frame):
                identity = await transport.session.probe()
            self.assertEqual(identity["capabilities"]["serverTransports"], ["http", "https"])

    async def test_wbs04_service_needs_matching_body_cardio_identity(self):
        # A …0006… device that is not a boot-12 Body Cardio stays unsupported.
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS04"
        frame = probe("WBS06", name="Body", boot=4, firmware=1181)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertFalse(identity["supported"])

    async def test_wbs13_candidate_and_unreviewed_versions_are_distinct(self):
        for version, expected in ((100, True), (101, True), (102, True), (103, True), (104, False), (1312, False)):
            transport = MockTransport("WBS06")
            transport.identity_only = True
            transport.wpp_profile = "WBS13"
            frame = probe("WBS06", name="Body Smart", secret="0123456789abcdef", boot=2, firmware=version)
            with patch(__name__ + ".probe", return_value=frame):
                result = await transport.session.probe()
            self.assertEqual(result["capabilities"]["ota"], expected)
            self.assertEqual(result["capabilities"]["serverWrite"], expected)
            self.assertEqual(result["capabilities"]["enrollment"], expected)
            self.assertFalse(result["capabilities"]["vendorFirmwareOfferRead"])
            if expected:
                record = transport.session.export("Example")
                self.assertEqual(record["format"], "YOW-BLE-device-v1")
                self.assertEqual(record["model"], "WBS13")
                self.assertEqual(record["firmware_version"], version)
                self.assertEqual(record["session_secret"], "0123456789abcdef")
            if not expected:
                with self.assertRaises(ProtocolError):
                    transport.session.export("Example")
                for key, value in result["capabilities"].items():
                    self.assertFalse(value, key)

    async def test_wbs13_import_requires_secret_even_on_candidate(self):
        transport = MockTransport("WBS06")
        transport.wpp_profile = "WBS13"
        frame = probe("WBS06", name="Body Smart", secret="", boot=2, firmware=100)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertFalse(identity["capabilities"]["enrollment"])
        with self.assertRaisesRegex(ProtocolError, "device secret"):
            transport.session.export("Example")

    async def test_wbs13_requires_its_reviewed_mtu_fields(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        transport.wpp_profile = "WBS13"
        frame = probe("WBS06", name="Body Smart", secret="", boot=2, firmware=1311)
        with patch(__name__ + ".probe", return_value=frame):
            await transport.session.probe()
        self.assertTrue(transport.session.capabilities()["ota"])
        original = transport.reply

        def omit_att_limit(packet):
            if Decoder().feed(packet)[0].command == 0x155:
                packet = encode(0x155, tlv(0x990, struct.pack(">H", 512)))
            original(packet)

        transport.reply = omit_att_limit
        with patch(__name__ + ".probe", return_value=frame):
            with self.assertRaises(ProtocolError):
                await transport.session.probe()
        self.assertIsNone(transport.session.identity)
        self.assertFalse(transport.ota)

    async def test_wbs13_unconfigured_wifi_has_an_empty_settings_reply(self):
        transport = MockTransport("WBS06")
        transport.wpp_profile = "WBS13"
        frame = probe("WBS06", name="Body Smart", boot=2, firmware=100)
        with patch(__name__ + ".probe", return_value=frame):
            await transport.session.probe()
        result = await transport.session.read_wifi()
        self.assertEqual(result["ssid"], "")
        self.assertTrue(result["unset"])

    async def test_classic_probe_respects_the_transport_model_allowlist(self):
        transport = MockTransport("WBS03")
        transport.allowed_models = frozenset({"WBS03"})
        frame = probe("WBS03", name="Withings WS50", boot=12, firmware=1023)
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS02")
        self.assertFalse(identity["supported"])
        self.assertFalse(identity["capabilities"]["ota"])
        self.assertFalse(identity["capabilities"]["wifiWrite"])
        sent = len(transport.sent)
        with self.assertRaises(ProtocolError):
            await transport.session.connect_wifi("Example", "test-password")
        with self.assertRaises(ProtocolError):
            await transport.session.install(b"", lambda *_: None)
        self.assertEqual(len(transport.sent), sent)

    async def test_ws50_unconfigured_wifi_accepts_the_stock_serial_reply(self):
        for firmware in (1721, 1023):
            with self.subTest(firmware=firmware):
                transport = MockTransport("WBS03")
                frame = probe("WBS03", name="Withings WS50", boot=12, firmware=firmware)
                with patch(__name__ + ".probe", return_value=frame):
                    identity = await transport.session.probe()
                self.assertEqual(identity["model"], "WBS02")

                async def reply_wifi(packet):
                    self.assertEqual(packet, serial_packet(encode(0x104)))
                    # Exact unconfigured response from test_ws50_owner_patch.py,
                    # including its SPP envelope; exercise fragmented reception.
                    response = bytes.fromhex("010100050101040000")
                    for i in range(0, len(response), 3):
                        transport.session.receive(response[i:i + 3])

                transport.write = reply_wifi
                result = await transport.session.read_wifi()
                self.assertEqual(result["ssid"], "")
                self.assertTrue(result["unset"])
                self.assertTrue(result["supported"])
                self.assertIn("observedAt", result)

    async def test_ws50_configured_wifi_still_validates_and_hides_password(self):
        transport = MockTransport("WBS03")
        frame = probe("WBS03", name="Withings WS50", boot=12, firmware=1023)
        with patch(__name__ + ".probe", return_value=frame):
            await transport.session.probe()
        value = b"\x07Test AP\x08password"
        responses = (
            (tlv(0x104, value), True),
            (tlv(0x104), False),  # Empty TLV is malformed, unlike no payload.
            (tlv(0x104, value[:-1]), False),
            (tlv(0x104, value) + tlv(0x104, value), False),
        )
        for payload, valid in responses:
            with self.subTest(payload=payload):
                async def reply_wifi(packet):
                    self.assertEqual(packet, serial_packet(encode(0x104)))
                    transport.reply(encode(0x104, payload))

                transport.write = reply_wifi
                if valid:
                    result = await transport.session.read_wifi()
                    self.assertEqual(result["ssid"], "Test AP")
                    self.assertNotIn("password", result)
                    self.assertNotIn("unset", result)
                else:
                    with self.assertRaises(ProtocolError):
                        await transport.session.read_wifi()

    async def test_wbs06_unconfigured_wifi_has_an_empty_settings_reply(self):
        transport = MockTransport("WBS06")
        await transport.session.probe()
        result = await transport.session.read_wifi()
        self.assertEqual(result["ssid"], "")
        self.assertTrue(result["unset"])
        self.assertTrue(result["supported"])

    async def test_wbs06_malformed_wifi_reply_is_still_rejected(self):
        transport = MockTransport("WBS06")
        await transport.session.probe()
        for payload in (tlv(0x104), tlv(0x105, b"\x00"), tlv(0x104, b"\x07Test AP")):
            with self.subTest(payload=payload):
                async def reply_wifi(packet, payload=payload):
                    transport.reply(encode(0x104, payload))

                transport.write = reply_wifi
                with self.assertRaises(ProtocolError):
                    await transport.session.read_wifi()

    async def test_empty_wifi_reply_means_unset_for_every_model(self):
        for model in ("WBS03", "WBS06"):
            with self.subTest(model=model):
                transport = MockTransport(model)
                await transport.session.probe()
                result = await transport.session.read_wifi()
                if not result["supported"]:
                    continue
                self.assertEqual(result["ssid"], "")
                self.assertTrue(result["unset"])

    async def test_body_smart_without_secret_is_identified_without_followup_commands(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        # Synthetic equivalent of the factory-new WBS13 response: an empty
        # secret plus another TLV, split into notifications by MockTransport.
        frame = probe("WBS06", name="Body Smart", secret="", boot=2, firmware=1311)
        frame = Frame(frame.command, frame.payload + tlv(0x12C, b"\x01"))
        with patch(__name__ + ".probe", return_value=frame):
            identity = await transport.session.probe()
        self.assertEqual(identity["name"], "Body Smart")
        self.assertEqual(identity["firmwareVersion"], 1311)
        self.assertEqual(identity["bootloaderVersion"], 2)
        self.assertFalse(identity["secretAvailable"])
        self.assertFalse(identity["supported"])
        self.assertNotIn("secret", identity)
        self.assertEqual(transport.sent, [encode(0x101, tlv(0x12A, b"\x01\x01\x00\x00\x00\x01"))])
        for capability in ("ota", "serverWrite", "wifiWrite", "completeSetup"):
            self.assertFalse(identity["capabilities"][capability])
        for operation in (
            lambda: transport.session.complete_setup(),
            lambda: transport.session.connect_wifi("Example", "password123"),
            lambda: transport.session.set_server("example.net", "https"),
            lambda: transport.session.set_time(1793000000, 3600, 1800000000, 7200),
            lambda: transport.session.install(bytes(200), lambda *p: None),
        ):
            with self.assertRaises(ProtocolError):
                await operation()
        with self.assertRaises(ProtocolError):
            transport.session.export("Example")
        self.assertEqual(len(transport.sent), 1)

    async def test_probe_still_rejects_missing_known_model_key_and_malformed_keys(self):
        for name, secret in (("Body", ""), ("Body", "bad-key"), ("Body Smart", "bad-key")):
            with self.subTest(name=name, secret=secret):
                transport = MockTransport("WBS06")
                frame = probe("WBS06", name=name, secret=secret)
                with patch(__name__ + ".probe", return_value=frame):
                    with self.assertRaisesRegex(ProtocolError, "invalid device identity"):
                        await transport.session.probe()
                self.assertIsNone(transport.session.identity)
                self.assertEqual(len(transport.sent), 1)

    async def test_new_service_cannot_enable_wbs06_commands_even_with_matching_identity(self):
        transport = MockTransport("WBS06")
        transport.identity_only = True
        identity = await transport.session.probe()
        self.assertFalse(identity["supported"])
        self.assertTrue(identity["secretAvailable"])
        self.assertFalse(identity["capabilities"]["ota"])
        self.assertEqual(len(transport.sent), 1)  # No MTU negotiation either.

    async def test_classic_waits_for_reset_then_retries_only_read_only_probe(self):
        transport = MockTransport("WBS03")
        writes = []
        original = transport.write
        probe_count = 0
        reset_delivered = False

        async def delayed(packet):
            nonlocal probe_count, reset_delivered
            writes.append(packet)
            if packet == b"\x01\x00":
                def reset():
                    nonlocal reset_delivered
                    reset_delivered = True
                    transport.session.receive(packet)
                asyncio.get_running_loop().call_later(0.02, reset)
                return
            self.assertTrue(reset_delivered)
            frame = Decoder().feed(packet[4:])[0]
            self.assertEqual(frame.command, 0x101)
            probe_count += 1
            if probe_count > 1:
                await original(packet)

        transport.write = delayed
        with patch("yow_bridge.models.session.CLASSIC_PROBE_FIRST_TIMEOUT", 0.03):
            identity = await transport.session.probe()
        self.assertEqual(identity["model"], "WBS03")
        self.assertEqual(probe_count, 2)
        self.assertEqual(writes.count(b"\x01\x00"), 1)
        self.assertFalse(transport.session.ota_started)

    async def test_control_frame_respects_negotiated_mtu(self):
        transport = MockTransport("WBS06")
        await transport.session.probe()
        transport.session.mtu = 20
        before = len(transport.sent)
        with self.assertRaisesRegex(ProtocolError, "negotiated MTU"):
            await transport.session.request(0x103, bytes(30))
        self.assertEqual(len(transport.sent), before)

    async def test_classic_ota_never_reduces_offered_packet_size(self):
        transport = MockTransport("WBS03")
        await transport.session.probe()
        transport.max_write = 64  # Offered payload is 64, plus four framing bytes.
        with self.assertRaisesRegex(ProtocolError, "RFCOMM MTU"):
            await transport.session.install(bytes(200), lambda *p: None)
        self.assertEqual(transport.total, 0)

    async def test_probe_and_ota_both_models(self):
        for model in ("WBS06", "WBS03"):
            transport = MockTransport(model)
            session = transport.session
            identity = await session.probe()
            self.assertNotIn("secret", identity)
            self.assertTrue(identity["capabilities"]["ota"])
            progress = []
            result = await session.install(
                bytes(range(256)) * 4, lambda *p: progress.append(p)
            )
            self.assertTrue(result["transferred"])
            self.assertFalse(result["runningFirmwareConfirmed"])
            self.assertEqual(transport.total, 1024)
            self.assertEqual(progress[-1], ("transfer_complete", 1024, 1024))

    async def test_old_and_new_versions_remain_supported_and_export_keeps_probe_time(self):
        for model, versions in (("WBS06", (1181, 123, 124, 125, 126, 127)), ("WBS03", (921, 100, 101, 102))):
            session = MockTransport(model).session
            await session.probe()
            session.identity["observedAt"] = "2026-01-01T00:00:00Z"
            for version in versions:
                session.identity["firmwareVersion"] = version
                self.assertTrue(session.capabilities()["ota"])
                self.assertEqual(session.capabilities()["serverWrite"], version not in (1181, 921))
                self.assertEqual(session.export("test")["firmware_version"], version)
                self.assertEqual(session.export("test")["captured_at"], 1767225600)

    async def test_probe_required(self):
        with self.assertRaises(ProtocolError):
            await MockTransport("WBS06").session.complete_setup()

    async def test_clock_wire(self):
        transport = MockTransport("WBS03")
        session = transport.session
        await session.probe()
        await session.set_time(1793000000, 3600, 1800000000, 7200)
        frame = Decoder().feed(transport.sent[-1][4:])[0]
        self.assertEqual(
            frame.value(0x501), struct.pack(">IiIi", 1793000000, 3600, 1800000000, 7200)
        )

    async def test_unrecognised_model_allows_identity_but_no_mutations(self):
        transport = MockTransport("WBS06")
        original = transport.reply

        def replace(packet):
            f = Decoder().feed(packet)[0]
            if f.command == 0x101:
                f = probe("WBS03")
            original(encode(f.command, f.payload))

        transport.reply = replace
        identity = await transport.session.probe()
        self.assertFalse(identity["supported"])
        self.assertFalse(identity["capabilities"]["ota"])
        self.assertFalse(identity["capabilities"]["wifiWrite"])
        self.assertNotIn("secret", identity)
        self.assertEqual(transport.session.identity["secret"], "0123456789abcdef")
        before = len(transport.sent)
        with self.assertRaisesRegex(ProtocolError, "unrecognised"):
            await transport.session.complete_setup()
        with self.assertRaisesRegex(ProtocolError, "unrecognised"):
            await transport.session.connect_wifi("Test", "password123")
        with self.assertRaisesRegex(ProtocolError, "unrecognised"):
            await transport.session.install(bytes(200), lambda *p: None)
        self.assertEqual(len(transport.sent), before)


class TimeContractTests(unittest.IsolatedAsyncioTestCase):
    async def test_server_vectors_are_encoded_without_python_timezone_math(self):
        import json
        from pathlib import Path

        vectors = json.loads(
            (
                Path(__file__).resolve().parents[2] / "contracts/time/v1/vectors.json"
            ).read_text()
        )
        for vector in vectors:
            transport = MockTransport("WBS06")
            await transport.session.probe()
            await transport.session.set_time(
                **{k: vector[k] for k in ("utcSeconds", "goff", "dst", "ngoff")}
            )
            frame = Decoder().feed(transport.sent[-1])[0]
            self.assertEqual(frame.value(0x501).hex(), vector["wppHex"])
