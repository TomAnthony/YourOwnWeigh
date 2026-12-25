"""Execute the WS-50 owner patch and stock WPP/DBLIB wrappers under Unicorn.

Requires Clang, unicorn, and YOW_WBS02_STOCK pointing to the private pinned v1721
image. Physical DB transactions/reads, serial-send and logging boundaries are
modelled; the patch, stock URL formatter, bank swap and reply framing execute.
No device access, downloads, or firmware outputs.
"""
import importlib.util
import json
import os
from pathlib import Path
import random
import struct
import stat
import tempfile
import unittest
from urllib.parse import unquote
from unittest.mock import patch

try:
    from unicorn import Uc, UC_ARCH_ARM, UC_MODE_THUMB, UC_MODE_MCLASS, UC_HOOK_CODE
    from unicorn.arm_const import (
        UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3,
        UC_ARM_REG_R5, UC_ARM_REG_R6, UC_ARM_REG_SP, UC_ARM_REG_LR, UC_ARM_REG_PC,
    )
except ImportError:
    Uc = None

ROOT = Path(__file__).resolve().parents[1]
SOURCE = os.environ.get("YOW_WBS02_STOCK")
CONTEXT = 0x20008000
ARG = 0x20002000
DEST = 0x20003000
BUFFER = 0x20004000
BANK_A, BANK_B = 0x20006000, 0x20006100
RETURN = 0x90000
SEND = 0x90010


class Machine:
    def __init__(self, image, manifest, storage=None):
        self.manifest = manifest
        self.storage = storage if storage is not None else {
            "banks": {BANK_A: {}, BANK_B: {}}, "active": BANK_A,
        }
        self.fail_write = False
        self.fail_read = False
        self.sent = []
        self.uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        self.uc.mem_map(0, 0x100000)
        self.uc.mem_write(0x4000, image[0x84:0x765dc])
        self.uc.mem_map(0x1fff0000, 0x20000)
        self.put(0x1fff198c, 1)  # DBLIB initialized
        self.put(0x1fff1988, self.storage["active"])
        self.put(0x1fff19a8, BANK_B if self.storage["active"] == BANK_A else BANK_A)
        self.uc.mem_write(0x1fff081f, b"factory.example.net\0")
        self.put(CONTEXT + 0x200, 0x10)  # serial framing, no fragmentation
        self.put(CONTEXT + 0x220, SEND | 1)
        self.put(CONTEXT + 0x224, BUFFER)
        self.put(CONTEXT + 0x228, 128)
        self.uc.hook_add(UC_HOOK_CODE, self.boundary)

    def get(self, address):
        return struct.unpack("<I", self.uc.mem_read(address, 4))[0]

    def put(self, address, value):
        self.uc.mem_write(address, struct.pack("<I", value))

    def ret(self, value=0):
        self.uc.reg_write(UC_ARM_REG_R0, value)
        self.uc.reg_write(UC_ARM_REG_PC, self.uc.reg_read(UC_ARM_REG_LR))

    def boundary(self, uc, address, size, _):
        r0, r1, r2, r3 = [uc.reg_read(reg) for reg in (
            UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3,
        )]
        if address in (0x2acf4, 0x2ad08, 0x2ab58, 0x2ab74):
            self.ret()  # scheduler/interrupt exclusion, not storage
        elif address == 0x51d7c:
            self.ret()  # debug output; keep native URL formatting unmodified
        elif address in (0x29d50, 0x29d90):
            # Real current-bank setter supplies destination, source, item, data,
            # and the length as the fifth ABI argument. Reject factory contexts.
            if r0 not in self.storage["banks"] or r1 not in self.storage["banks"]:
                raise AssertionError("Owner write escaped the user DB banks")
            if self.fail_write:
                self.ret(1)
            else:
                length = self.get(uc.reg_read(UC_ARM_REG_SP))
                bank = dict(self.storage["banks"][r1])
                bank[r2] = bytes(uc.mem_read(r3, length))
                self.storage["banks"][r0] = bank
                self.ret()
        elif address == 0x29bc8:
            # Execute the real bank-swap tail; remember the committed bank for
            # the next power-on, whose RAM is otherwise constructed from zero.
            self.storage["active"] = self.get(0x1fff1988)
        elif address == 0x58e3a:
            item, capacity = struct.unpack("<HH", uc.mem_read(r1, 4))
            value = self.storage["banks"].get(r0, {}).get(item)
            if self.fail_read or value is None:
                self.ret(3)
            elif len(value) > capacity:
                self.ret(1)
            else:
                uc.mem_write(r2, value)
                self.ret()
        elif address == SEND:
            self.sent.append(bytes(uc.mem_read(r1, r2)))
            self.ret()

    def call(self, address, *args, end=RETURN):
        self.uc.reg_write(UC_ARM_REG_SP, 0x2000f000)
        self.uc.reg_write(UC_ARM_REG_LR, RETURN | 1)
        for reg, value in zip((UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2, UC_ARM_REG_R3), args):
            self.uc.reg_write(reg, value)
        self.uc.emu_start(address | 1, end, count=100000)
        if self.uc.reg_read(UC_ARM_REG_PC) != end:
            raise AssertionError("Firmware did not return within the instruction bound")
        return self.uc.reg_read(UC_ARM_REG_R0)

    def owner(self, host=None):
        value = b"\x01\x00\x00" if host is None else b"\x01\x01" + bytes([len(host)]) + host
        payload = b"\x01\x70" + struct.pack(">H", len(value)) + value
        self.uc.mem_write(ARG, payload)
        result = self.call(0x1e5b8, CONTEXT, 0x170, ARG, len(payload))
        if result == 0:
            self.uc.mem_write(CONTEXT + 0x24c, b"\x04")
            self.call(self.get(CONTEXT + 0x198), CONTEXT)
        return result

    def reply(self):
        packet = self.sent[-1]
        if packet[:2] != b"\x01\x01" or int.from_bytes(packet[2:4], "big") != len(packet) - 4:
            raise AssertionError("Invalid serial packet")
        frame = packet[4:]
        if frame[:3] != b"\x01\x01\x70" or int.from_bytes(frame[3:5], "big") != len(frame) - 5:
            raise AssertionError("Invalid WPP response")
        if frame[5:7] != b"\x01\x70" or int.from_bytes(frame[7:9], "big") != len(frame) - 9:
            raise AssertionError("Invalid owner TLV")
        return frame[9:]


def person(user_id, sex=0, mode=3, height=1.8, age=35.2):
    return struct.pack("<I8shHff", user_id, b"TST", sex, mode, height, age).ljust(72, b"\0")


def weigh_in(candidates, weight, impedance, heart_rate=0):
    slots = (list(candidates) + [0, 0, 0])[:3]
    return struct.pack("<II3IBIfiIBI", 7, len(candidates), *slots, 0, 1766400000, weight,
                       impedance, 8 if heart_rate else 0, heart_rate, 0)


class Uploader:
    """Runs the stock upload builder, fat routine and formatter on one stored weigh-in.

    The roster read, heap, logging and the HTTP request are modelled.
    """
    RECORD, ROSTER, HEAP = 0x20002000, 0x20003000, 0x20004000

    def __init__(self, image):
        self.uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB | UC_MODE_MCLASS)
        self.uc.mem_map(0, 0x100000)
        self.uc.mem_write(0x4000, image[0x84:0x765dc])
        self.uc.mem_map(0x1fff0000, 0x20000)
        for address in (0x51d7c, 0x3945c, 0x513a4, 0x508b4, 0x14db0, 0x58fae, 0x51394, 0x2706c):
            self.uc.hook_add(UC_HOOK_CODE, self.boundary, begin=address, end=address)

    def boundary(self, uc, address, size, _):
        r0, r1, r2 = [uc.reg_read(reg) for reg in (UC_ARM_REG_R0, UC_ARM_REG_R1, UC_ARM_REG_R2)]
        value = 0
        if address == 0x58fae:
            if (r0, r2) != (5, 576):
                raise AssertionError("Unexpected database read")
            uc.mem_write(r1, self.roster)
        elif address == 0x51394:
            value, self.heap = self.heap, self.heap + 0x800
        elif address == 0x2706c:
            self.body = bytes(uc.mem_read(r1, 1800)).split(b"\0")[0].decode()
            value = 1  # end the upload here
        uc.reg_write(UC_ARM_REG_R0, value)
        uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR))

    def run(self, address, end=RETURN, **registers):
        self.uc.reg_write(UC_ARM_REG_SP, 0x2000f000)
        self.uc.reg_write(UC_ARM_REG_LR, RETURN | 1)
        for name, value in registers.items():
            self.uc.reg_write({"r0": UC_ARM_REG_R0, "r1": UC_ARM_REG_R1, "r5": UC_ARM_REG_R5,
                               "r6": UC_ARM_REG_R6}[name], value)
        self.uc.emu_start(address | 1, end, count=3000000)
        if self.uc.reg_read(UC_ARM_REG_PC) != end:
            raise AssertionError("Firmware did not return within the instruction bound")
        return self.uc.reg_read(UC_ARM_REG_R0)

    def upload(self, record, roster):
        self.roster, self.heap, self.body = roster.ljust(576, b"\0"), self.HEAP, None
        self.uc.mem_write(self.RECORD, record)
        self.run(0x27ab8, r0=self.RECORD)
        head, groups = self.body.split("&measuregrps=")
        return head, json.loads(unquote(groups))["measuregrps"]

    def displayed_fat(self, record, roster):
        """Percentage the display code draws after this weigh-in, None without one."""
        self.uc.mem_write(self.RECORD, record)
        self.uc.mem_write(self.ROSTER, roster.ljust(576, b"\0"))
        if self.run(0xad70, r0=self.RECORD, r1=self.ROSTER):
            return None
        weight, = struct.unpack_from("<I", record, 25)
        mass, = struct.unpack("<I", self.uc.mem_read(0x1fff1118, 4))
        mass = self.run(0x505d8, r0=mass, r1=0x42c80000)
        shown = self.run(0x302ca, end=0x302e4, r5=weight, r6=mass)
        return round(struct.unpack("<f", struct.pack("<I", shown))[0], 1)


@unittest.skipUnless(Uc is not None and SOURCE, "requires unicorn and YOW_WBS02_STOCK")
class WBS02BodyCompositionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("ws50_patch_upload", ROOT / "firmware/ws50/v1721/patch.py")
        patch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(patch)
        stock = patch.source_bytes(Path(SOURCE))
        cls.stock, cls.owner = Uploader(stock), Uploader(patch.build(stock)[0])

    def test_upload_carries_the_displayed_fat_and_masses_that_add_up(self):
        record, roster = weigh_in([11], 78.278, 520, heart_rate=61), person(99) + person(11)
        self.assertEqual(self.owner.displayed_fat(record, roster), 19.5)
        weight_group, heart_group = self.owner.upload(record, roster)[1]
        self.assertEqual(weight_group["measures"], [
            {"value": 78278, "type": 1, "unit": -3}, {"value": 520, "type": 16, "unit": 0},
            {"value": 19500, "type": 6, "unit": -3}, {"value": 15246, "type": 8, "unit": -3},
            {"value": 63032, "type": 5, "unit": -3},
        ])
        self.assertEqual(heart_group["measures"], [{"value": 61, "type": 11, "unit": 0}])

    def test_random_weigh_ins_match_the_display_and_leave_the_rest_unchanged(self):
        rng, with_fat = random.Random(1), 0
        for _ in range(1000):
            roster = person(99, sex=1) + person(
                11, rng.randint(0, 1), rng.choice((0, 1, 2, 3, 3, 3, 4, 5, 6, 0x83, 0x84)),
                round(rng.uniform(1.0, 2.1), 2),
                rng.choice((6.5, 9.5, 15, 15.7, 16.4, 17, round(rng.uniform(17, 90), 2))))
            impedance = rng.choice((0, *(rng.randint(250, 1000) for _ in range(4))))
            record = weigh_in([11], round(rng.uniform(15, 200), 3), impedance, rng.choice((0, 61)))
            shown = self.owner.displayed_fat(record, roster) if impedance else None
            head, groups = self.owner.upload(record, roster)
            measures = groups[0]["measures"]
            added = {m["type"]: m["value"] for m in measures if m["type"] in (5, 6, 8)}
            groups[0]["measures"] = [m for m in measures if m["type"] not in (5, 6, 8)]
            with self.subTest(record=record.hex(), roster=roster[72:92].hex()):
                self.assertEqual((head, groups), self.stock.upload(record, roster))
                if shown is None:
                    self.assertEqual(added, {})
                else:
                    with_fat += 1
                    self.assertEqual(added[6], round(shown * 1000))
                    self.assertEqual(added[5] + added[8], measures[0]["value"])
        self.assertGreater(with_fat, 300)

    def test_unidentified_people_upload_as_stock(self):
        roster = person(11) + person(99, sex=1)
        for candidates in ([], [11, 99], [55]):
            with self.subTest(candidates=candidates):
                record = weigh_in(candidates, 78.278, 520)
                self.assertEqual(self.owner.upload(record, roster), self.stock.upload(record, roster))


class WBS02BuildOutputTests(unittest.TestCase):
    def test_new_output_directory_is_private_and_writable(self):
        spec = importlib.util.spec_from_file_location("ws50_output", ROOT / "firmware/ws50/v1721/patch.py")
        patch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(patch)
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / "private" / "firmware.bin"
            patch.write_new(output, b"first image")
            self.assertEqual(stat.S_IMODE(output.parent.stat().st_mode), 0o700)
            self.assertEqual(output.read_bytes(), b"first image")
            patch.write_new(output, b"replacement image")
            self.assertEqual(output.read_bytes(), b"replacement image")


@unittest.skipUnless(Uc is not None and SOURCE, "requires unicorn and YOW_WBS02_STOCK")
class WBS02OwnerPatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("ws50_patch", ROOT / "firmware/ws50/v1721/patch.py")
        patch = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(patch)
        cls.image, cls.manifest = patch.build(patch.source_bytes(Path(SOURCE)))
        cls.patch = patch
        cls.stock = patch.source_bytes(Path(SOURCE))
    def machine(self, storage=None):
        return Machine(self.image, self.manifest, storage)

    def test_startup_face_replaces_only_the_pinned_hello_bitmap(self):
        face = (ROOT / "firmware/ws50/v1721/startup_face_37x26.bin").read_bytes()
        hello = self.stock[self.patch.HELLO_OFFSET:self.patch.HELLO_OFFSET + self.patch.BITMAP_SIZE]
        start = self.patch.HELLO_OFFSET
        self.assertEqual(len(face), self.patch.BITMAP_SIZE)
        self.assertNotEqual(face, hello)
        self.assertEqual(self.image[start:start + self.patch.BITMAP_SIZE], face)
        self.assertEqual(self.image.count(face), 1)
        self.assertEqual(self.stock.count(hello), 1)
        self.assertEqual(self.patch.u32(self.image, self.patch.HELLO_POINTER_LITERAL),
                         self.patch.HELLO_POINTER)

    def test_structurally_valid_compiler_drift_is_rejected(self):
        code, symbols = self.patch.compile_code()
        # A trailing Thumb NOP leaves all entry points and container checks
        # valid, but it is not the hardware-qualified release.
        with patch.object(self.patch, "compile_code", return_value=(code + bytes.fromhex("00bf"), symbols)):
            with self.assertRaises(ValueError):
                self.patch.build(self.stock)

    def test_stock_wifi_read_returns_an_empty_object_when_unconfigured(self):
        m = self.machine()
        # Execute the patched call in its real dispatcher context, including
        # the original handler and dispatcher tail, not merely the wrapper.
        self.assertEqual(m.call(0x1e5b8, CONTEXT, 0x104, ARG, 0), 0)
        m.uc.mem_write(CONTEXT + 0x24c, b"\x04")
        m.call(m.get(CONTEXT + 0x198), CONTEXT)
        self.assertEqual(m.sent, [b"\x01\x01\x00\x05\x01\x01\x04\x00\x00"])

    def test_owner_survives_fresh_ram_and_dns_and_http_agree(self):
        m = self.machine()
        host = b"scales.example.com"
        self.assertEqual(m.owner(host), 0)
        self.assertEqual(m.reply(), b"\x01\x01\x00" + bytes([len(host)]) + host)
        reboot = self.machine(m.storage)
        self.assertEqual(reboot.owner(), 0)
        self.assertEqual(reboot.reply(), b"\x01\x00\x00" + bytes([len(host)]) + host)
        self.assertEqual(reboot.call(0x1eeec, 2, DEST, 64, end=0x1eef0), 0)
        self.assertEqual(bytes(reboot.uc.mem_read(DEST, len(host) + 1)), host + b"\0")
        reboot.uc.mem_write(DEST, b"x" * 64)
        self.assertEqual(reboot.call(0x26cd8, DEST, 0, end=0x26cdc), DEST)
        self.assertEqual(bytes(reboot.uc.mem_read(DEST, len(host) + 1)), host + b"\0")

    def test_native_url_builder_uses_http_even_when_callers_request_tls(self):
        m = self.machine()
        m.owner(b"10.0.1.90")
        # Run the entire stock URL builder, including its format-string branch
        # and snprintf. A hostname-only check misses HTTPS selected by callers.
        for mode, path in ((1, b"once"), (0, b"cgi-bin/measure")):
            with self.subTest(mode=mode, path=path):
                m.uc.mem_write(ARG, path + b"\0")
                m.uc.mem_write(DEST, b"x" * 220)
                m.call(0x26cc0, DEST, ARG, mode)
                url = bytes(m.uc.mem_read(DEST, 220)).split(b"\0", 1)[0]
                self.assertEqual(url, b"http://10.0.1.90/" + path)

    def test_write_failure_keeps_committed_host_and_reports_failure(self):
        m = self.machine()
        self.assertEqual(m.owner(b"old.example.com"), 0)
        m.fail_write = True
        self.assertEqual(m.owner(b"new.example.com"), 0)
        self.assertEqual(m.reply(), b"\x01\x01\x03\x00")
        reboot = self.machine(m.storage)
        reboot.owner()
        self.assertEqual(reboot.reply(), b"\x01\x00\x00\x0fold.example.com")

    def test_unset_and_failed_reads_do_not_use_factory_ram_host(self):
        m = self.machine()
        m.owner()
        self.assertEqual(m.reply(), b"\x01\x00\x02\x00")
        m.owner(b"saved.example.com")
        m.fail_read = True
        m.owner()
        self.assertEqual(m.reply(), b"\x01\x00\x02\x00")
        self.assertEqual(m.call(int(self.manifest["ownerDnsAddress"], 16), 2, DEST, 64), 1)
        self.assertEqual(bytes(m.uc.mem_read(DEST, 1)), b"\0")

    def test_hostname_limit_is_enforced_before_storage(self):
        m = self.machine()
        self.assertEqual(m.owner(b"a" * 59), 0)
        self.assertEqual(m.reply(), b"\x01\x01\x00\x3b" + b"a" * 59)
        committed = {key: dict(value) for key, value in m.storage["banks"].items()}
        payload = b"\x01\x70\x00\x3f\x01\x01\x3c" + b"a" * 60
        m.uc.mem_write(ARG, payload)
        self.assertEqual(m.call(int(self.manifest["ownerCommandAddress"], 16),
                                CONTEXT, 0x170, ARG, len(payload)), 0xffffffff)
        self.assertEqual(m.storage["banks"], committed)


if __name__ == "__main__":
    unittest.main()
