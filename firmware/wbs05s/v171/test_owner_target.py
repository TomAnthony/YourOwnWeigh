#!/usr/bin/env python3
"""Exercise the WBS05S v100 owner command (WPP 0x170) through the injected handler.

Runs the actual compiled ARM with synthetic DBLIB and stock-call stubs, driving
the same staged-write/read protocol the Python bridge speaks. Covers direct and
chunked (ATT20) writes, readback, the withings.net guard, and bad input.
Usage: python test_owner_target.py PATH_TO_STOCK_wbs05s_171.bin
"""
from __future__ import annotations

import struct
import sys

import constants as C
from build import build
from unicorn import UC_ARCH_ARM, UC_HOOK_CODE, UC_MODE_THUMB, Uc
from unicorn.arm_const import (
    UC_ARM_REG_LR, UC_ARM_REG_PC, UC_ARM_REG_R0, UC_ARM_REG_R1,
    UC_ARM_REG_R2, UC_ARM_REG_R3, UC_ARM_REG_SP,
)

STOP = 0x00000001           # LR sentinel (address 0 is mapped)
PAYLOAD = 0x20001000
CTX = 0x20002000
STACK = 0x2003F000


class Rig:
    def __init__(self, image, meta):
        self.handler = meta["handler_va"]
        self.app = bytes(image[C.APP_FILE : C.APP_FILE + C.APP_SIZE + C.EXTRA])
        self.dblib: dict[int, bytes] = {}
        self.set_fail_on = None
        self.reply = None

    def _ret(self, uc):
        # Return from a stub keeping the Thumb bit so unicorn stays in Thumb mode.
        uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR) | 1)

    def _hook(self, uc, address, size, _):
        a = address & ~1
        if a == 0:
            uc.emu_stop()
            return
        if a == (C.DB_GET & ~1):
            item = uc.reg_read(UC_ARM_REG_R0) & 0xFFFF
            buf = uc.reg_read(UC_ARM_REG_R1)
            length = uc.reg_read(UC_ARM_REG_R2) & 0xFFFF
            if item in self.dblib:
                uc.mem_write(buf, self.dblib[item][:length])
                uc.reg_write(UC_ARM_REG_R0, 0)
            else:
                uc.reg_write(UC_ARM_REG_R0, 2)
            self._ret(uc)
            return
        if a == (C.DB_SET & ~1):
            item = uc.reg_read(UC_ARM_REG_R0) & 0xFFFF
            buf = uc.reg_read(UC_ARM_REG_R1)
            length = uc.reg_read(UC_ARM_REG_R2) & 0xFFFF
            if self.set_fail_on == item:
                uc.reg_write(UC_ARM_REG_R0, 3)
            else:
                self.dblib[item] = bytes(uc.mem_read(buf, length))
                uc.reg_write(UC_ARM_REG_R0, 0)
            self._ret(uc)
            return
        if a == (C.REPLY_INIT & ~1):
            buf = uc.reg_read(UC_ARM_REG_R0)
            uc.mem_write(buf, b"\x00" * C.REPLY_LEN_OFFSET)
            uc.mem_write(buf + C.REPLY_LEN_OFFSET, struct.pack("<H", 5))
            self._ret(uc)
            return
        if a == (C.WPP_REPLY & ~1):
            buf = uc.reg_read(UC_ARM_REG_R2)
            length = struct.unpack("<H", uc.mem_read(buf + C.REPLY_LEN_OFFSET, 2))[0]
            self.reply = bytes(uc.mem_read(buf, length))
            uc.reg_write(UC_ARM_REG_R0, 0)
            self._ret(uc)
            return

    def call(self, payload: bytes):
        uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB)
        uc.mem_map(0, 0x10000)                      # low page for the STOP sentinel
        uc.mem_map(0x08000000, 0x100000)            # flash
        uc.mem_map(0x20000000, 0x40000)             # RAM
        uc.mem_write(C.APP_VA, self.app)
        uc.mem_write(PAYLOAD, payload or b"\x00")
        uc.reg_write(UC_ARM_REG_SP, STACK)
        uc.reg_write(UC_ARM_REG_LR, STOP)
        uc.reg_write(UC_ARM_REG_R0, CTX)
        uc.reg_write(UC_ARM_REG_R1, PAYLOAD)
        uc.reg_write(UC_ARM_REG_R2, len(payload))
        uc.hook_add(UC_HOOK_CODE, self._hook)
        self.reply = None
        uc.emu_start(self.handler | 1, STOP & ~1, timeout=5_000_000, count=200000)
        return self.reply


def tlv(op, extra=b""):
    value = bytes([1, op]) + extra          # value[0]=1, value[1]=op, value[2:]=args
    return bytes([1, 0x70, 0, len(value)]) + value


def parse(reply):
    # reply: [5]=01 [6]=70 [7]=00 [8]=inner [9]=01 [10]=op [11]=status [12]=mode [13]=hostlen [14:]=host
    assert reply is not None and reply[5:7] == bytes([1, 0x70]), reply and reply.hex()
    return dict(op=reply[10], status=reply[11], mode=reply[12], hostlen=reply[13], host=reply[14:])


def staged_write(rig, host: bytes, mode: int, ident=0x42):
    r = parse(rig.call(tlv(2, bytes([ident, mode, len(host)]))))
    assert r["status"] == 0, ("begin", r)
    off = 0
    while off < len(host):
        chunk = host[off : off + 6]
        r = parse(rig.call(tlv(3, bytes([ident, off, len(chunk)]) + chunk)))
        assert r["status"] == 0, ("data", off, r)
        off += len(chunk)
    return parse(rig.call(tlv(4, bytes([ident]))))


def read_back(rig):
    r = parse(rig.call(tlv(5, bytes([0]))))
    if r["status"] != 0:
        return None
    total = r["hostlen"]
    host = r["host"][: min(6, total)]
    while len(host) < total:
        r = parse(rig.call(tlv(5, bytes([len(host)]))))
        if r["status"] != 0:
            break
        host += r["host"][: total - len(host)]
    return host[:total]


def main():
    source = open(sys.argv[1], "rb").read() if len(sys.argv) > 1 else open(
        "local/firmware/wbs05s/"
        "wbs05s_171_jm1oTs.bin", "rb").read()
    image, meta = build(source)

    # 1) Staged (ATT20) write of a YOW host over HTTPS, then read it back.
    rig = Rig(image, meta)
    host = b"yow.example.net"
    r = staged_write(rig, host, mode=1)
    assert r["status"] == 0, r
    assert rig.dblib[2] == host + b"\x00", rig.dblib.get(2)
    assert read_back(rig) == host, read_back(rig)
    print("PASS staged write+readback:", host.decode(), "-> DBLIB item 2 =", rig.dblib[2])

    # 2) Direct (op1) write of a different host.
    rig = Rig(image, meta)
    host2 = b"scale.lan"
    r = parse(rig.call(tlv(1, bytes([0, len(host2)]) + host2)))
    assert r["status"] == 0 and rig.dblib[2] == host2 + b"\x00", (r, rig.dblib.get(2))
    print("PASS direct write:", host2.decode())

    # 3) Reject a withings.net host (the guard) and an over-length host.
    rig = Rig(image, meta)
    bad = b"wbs05s-ws.withings.net"
    r = parse(rig.call(tlv(1, bytes([0, len(bad)]) + bad)))
    assert r["status"] != 0 and 2 not in rig.dblib, ("withings guard", r, rig.dblib)
    toolong = b"a" * 49
    r = parse(rig.call(tlv(1, bytes([0, len(toolong)]) + toolong)))
    assert r["status"] != 0 and 2 not in rig.dblib, ("len guard", r)
    print("PASS rejects withings.net host and >48-byte host")

    # 4) Read with no stored owner reports "unset" (status 2).
    rig = Rig(image, meta)
    r = parse(rig.call(tlv(5, bytes([0]))))
    assert r["status"] == 2, r
    print("PASS empty read reports unset")

    # 5) A failed DBLIB persist surfaces as an error, not a false success.
    rig = Rig(image, meta)
    rig.set_fail_on = 2
    r = staged_write(rig, b"yow.example.net", mode=1)
    assert r["status"] != 0, r
    print("PASS persistence failure reported")

    print("\nAll WBS05S owner-handler emulation tests passed.")


if __name__ == "__main__":
    main()
