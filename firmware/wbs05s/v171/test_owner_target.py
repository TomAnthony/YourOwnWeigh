#!/usr/bin/env python3
"""Exercise the WBS05S v100 owner command (WPP 0x170) through the injected handler.

Runs the actual compiled ARM with synthetic DBLIB and stock-call stubs, driving
the same staged-write/read protocol the Python bridge speaks. Covers direct and
chunked (ATT20) writes, readback, the withings.net guard, and bad input.
Usage: python test_owner_target.py [local/firmware/wbs05s/wbs05s_171_jm1oTs.bin]
"""
from __future__ import annotations

import struct
import sys
from pathlib import Path

import constants as C
from build import build
from unicorn import UC_ARCH_ARM, UC_HOOK_CODE, UC_MODE_THUMB, Uc
from unicorn.arm_const import (
    UC_ARM_REG_LR, UC_ARM_REG_PC, UC_ARM_REG_R0, UC_ARM_REG_R1,
    UC_ARM_REG_R2, UC_ARM_REG_R3, UC_ARM_REG_R4, UC_ARM_REG_R5,
    UC_ARM_REG_R6, UC_ARM_REG_R7, UC_ARM_REG_R8, UC_ARM_REG_R9, UC_ARM_REG_R10,
    UC_ARM_REG_R11, UC_ARM_REG_SP,
)
from codegen import thumb_bl

DEFAULT_SOURCE = (Path(__file__).resolve().parents[3]
                  / "local/firmware/wbs05s/wbs05s_171_jm1oTs.bin")
STOP = 0x00000001           # LR sentinel (address 0 is mapped)
PAYLOAD = 0x20001000
CTX = 0x20002000
STACK = 0x2003F000


class Rig:
    def __init__(self, image, meta, setup_state=0):
        # The stock getter is not stubbed: it runs and reads this RAM word, as on
        # the scale. 0 = setup window open, 1 = closed (the boot value).
        self.setup_state = setup_state
        self.handler = meta["handler_va"]
        self.scheme_tramp = meta["scheme_trampoline_va"]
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
        uc.mem_write(C.SETUP_STATE_RAM, struct.pack("<I", self.setup_state))
        uc.reg_write(UC_ARM_REG_SP, STACK)
        uc.reg_write(UC_ARM_REG_LR, STOP)
        uc.reg_write(UC_ARM_REG_R0, CTX)
        uc.reg_write(UC_ARM_REG_R1, PAYLOAD)
        uc.reg_write(UC_ARM_REG_R2, len(payload))
        uc.hook_add(UC_HOOK_CODE, self._hook)
        self.reply = None
        uc.emu_start(self.handler | 1, STOP & ~1, timeout=5_000_000, count=200000)
        return self.reply

    def scheme(self, flag, store_reg=0xA5A5A5A5):
        """Enter the scheme trampoline the way the stock URL builder does: r3 = the
        stock flag, r9 (sb) = the value the replaced stack store must write, lr =
        the return point. Callee-saved registers get sentinels to prove preservation."""
        uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB)
        uc.mem_map(0, 0x10000)
        uc.mem_map(0x08000000, 0x100000)
        uc.mem_map(0x20000000, 0x40000)
        uc.mem_write(C.APP_VA, self.app)
        uc.mem_write(STACK, b"\x00" * 8)
        saved = {
            UC_ARM_REG_R4: 0x44444444, UC_ARM_REG_R5: 0x55555555,
            UC_ARM_REG_R6: 0x66666666, UC_ARM_REG_R7: 0x77777777,
            UC_ARM_REG_R8: 0x88888888, UC_ARM_REG_R10: 0xAAAAAAAA,
            UC_ARM_REG_R11: 0xBBBBBBBB,
        }
        for reg, value in saved.items():
            uc.reg_write(reg, value)
        uc.reg_write(UC_ARM_REG_R9, store_reg)
        uc.reg_write(UC_ARM_REG_R3, flag)
        uc.reg_write(UC_ARM_REG_SP, STACK)
        uc.reg_write(UC_ARM_REG_LR, STOP)
        uc.hook_add(UC_HOOK_CODE, self._hook)
        uc.emu_start(self.scheme_tramp | 1, STOP & ~1, timeout=5_000_000, count=200000)
        for reg, value in saved.items():
            assert uc.reg_read(reg) == value, ("callee-saved register clobbered", reg)
        assert uc.reg_read(UC_ARM_REG_R9) == store_reg, "sb clobbered"
        assert uc.reg_read(UC_ARM_REG_SP) == STACK, "stack unbalanced"
        stored = struct.unpack("<I", uc.mem_read(STACK, 4))[0]
        assert stored == store_reg, ("replayed stack store missing", hex(stored))
        return uc.reg_read(UC_ARM_REG_R3)


def tlv(op, extra=b""):
    value = bytes([1, op]) + extra          # value[0]=1, value[1]=op, value[2:]=args
    return bytes([1, 0x70, 0, len(value)]) + value


def scheme_static_check(image, meta, source):
    """The scheme hook replaces exactly the 4-byte stack store; the stock flag load
    before it and the flag comparison after it must be untouched."""
    def at(buf, va, n):
        off = C.app_offset(va)
        return bytes(buf[off : off + n])

    assert at(source, C.SCHEME_HOOK_VA, 4) == C.SCHEME_HOOK_ORIGINAL
    assert at(image, C.SCHEME_HOOK_VA, 4) == thumb_bl(C.SCHEME_HOOK_VA, meta["scheme_trampoline_va"])
    assert at(image, C.SCHEME_HOOK_VA - 2, 2) == bytes.fromhex("689b")   # flag load
    assert at(image, C.SCHEME_HOOK_VA + 4, 2) == bytes.fromhex("012b")   # flag comparison
    assert at(source, C.SCHEME_HOOK_VA - 2, 2) == at(image, C.SCHEME_HOOK_VA - 2, 2)
    assert at(source, C.SCHEME_HOOK_VA + 4, 2) == at(image, C.SCHEME_HOOK_VA + 4, 2)
    print("PASS scheme hook replaces only the stack store (neighbouring flag load/compare untouched)")


def scheme_check(image, meta):
    host = b"yow.example.net"

    # No owner record: the stock flag passes through unchanged (whatever it is).
    rig = Rig(image, meta)
    assert rig.scheme(1) == 1 and rig.scheme(7) == 7 and rig.scheme(0) == 0
    print("PASS no owner record -> stock scheme flag unchanged")

    # An https record leaves the stock flag alone.
    rig = Rig(image, meta)
    r = parse(rig.call(tlv(1, bytes([1, len(host)]) + host)))
    assert r["status"] == 0 and r["mode"] == 1, r
    assert rig.scheme(1) == 1
    print("PASS https record -> stock flag (https) unchanged")

    # An http record turns the flag into 0 => "http://%s/%s" => plain TCP on port 80.
    rig = Rig(image, meta)
    r = parse(rig.call(tlv(1, bytes([0, len(host)]) + host)))
    assert r["status"] == 0 and r["mode"] == 0, r
    assert rig.scheme(1) == 0
    print("PASS http record -> scheme flag 0 (callee-saved regs, sb replay and stack all intact)")

    # Staged (ATT20) http write behaves identically.
    rig = Rig(image, meta)
    r = staged_write(rig, host, mode=0)
    assert r["status"] == 0, r
    assert rig.scheme(1) == 0
    print("PASS staged http write -> scheme flag 0")

    # A stale/inconsistent record must never redirect: item 2 drifted, was truncated,
    # was extended, or the record itself is corrupt.
    for label, mutate in (
        ("item 2 changed", lambda d: d.__setitem__(2, b"other.example.net\x00")),
        ("item 2 truncated", lambda d: d.__setitem__(2, host[:-1] + b"\x00")),
        ("item 2 extended", lambda d: d.__setitem__(2, host + b"x\x00")),
        ("item 2 removed", lambda d: d.pop(2)),
        ("record magic corrupt", lambda d: d.__setitem__(0x1F0, b"\x00" * len(d[0x1F0]))),
        ("record removed", lambda d: d.pop(0x1F0)),
    ):
        rig = Rig(image, meta)
        parse(rig.call(tlv(1, bytes([0, len(host)]) + host)))
        assert rig.scheme(1) == 0
        mutate(rig.dblib)
        assert rig.scheme(1) == 1, (label, "must fall back to the stock https flag")
    print("PASS stale/corrupt record never forces http (6 cases fall back to stock)")


def trampoline_check(image, meta):
    """Drive the injected trampoline the way the live dispatcher does and prove it
    hands WPP_REPLY the session base (r4 - 0x358), not the dispatcher's own r4, and
    then suppresses the stock deferred reply before rejoining the clean epilogue."""
    app = bytes(image[C.APP_FILE : C.APP_FILE + C.APP_SIZE + C.EXTRA])
    base_ctx = CTX
    r4 = base_ctx + C.DISPATCH_CTX_DELTA          # what the dispatcher actually holds
    seen = {}

    uc = Uc(UC_ARCH_ARM, UC_MODE_THUMB)
    uc.mem_map(0, 0x10000)
    uc.mem_map(0x08000000, 0x100000)
    uc.mem_map(0x20000000, 0x40000)
    uc.mem_write(C.APP_VA, app)
    payload = tlv(2, bytes([0x42, 1, 9]))         # op=2 stage-begin, a real request
    uc.mem_write(PAYLOAD, payload)

    def hook(uc, address, size, _):
        a = address & ~1
        if a in (C.DB_GET & ~1, C.DB_SET & ~1):
            uc.reg_write(UC_ARM_REG_R0, 0)        # DBLIB ok
            uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR) | 1)
        elif a == (C.REPLY_INIT & ~1):
            buf = uc.reg_read(UC_ARM_REG_R0)
            uc.mem_write(buf, b"\x00" * C.REPLY_LEN_OFFSET)
            uc.mem_write(buf + C.REPLY_LEN_OFFSET, struct.pack("<H", 5))
            uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR) | 1)
        elif a == (C.WPP_REPLY & ~1):
            seen["wpp_ctx"] = uc.reg_read(UC_ARM_REG_R0)
            seen["wpp_cmd"] = uc.reg_read(UC_ARM_REG_R1)
            uc.reg_write(UC_ARM_REG_R0, 0)
            uc.reg_write(UC_ARM_REG_PC, uc.reg_read(UC_ARM_REG_LR) | 1)
        elif a == meta["handler_va"]:
            seen["handler_ctx"] = uc.reg_read(UC_ARM_REG_R0)
        elif a == C.DISPATCH_RESUME_REPLIED_VA:   # trampoline rejoined the epilogue
            seen["resume"] = a
            seen["ctx_word"] = struct.unpack("<I", uc.mem_read(r4, 4))[0]
            uc.emu_stop()

    uc.reg_write(UC_ARM_REG_SP, STACK)
    uc.reg_write(UC_ARM_REG_LR, STOP)
    uc.reg_write(UC_ARM_REG_R4, r4)               # dispatcher ctx = base + 0x358
    uc.reg_write(UC_ARM_REG_R5, 0x170)            # command
    uc.reg_write(UC_ARM_REG_R6, PAYLOAD)
    uc.reg_write(UC_ARM_REG_R7, len(payload))
    uc.hook_add(UC_HOOK_CODE, hook)
    uc.emu_start(meta["trampoline_va"] | 1, STOP & ~1, timeout=5_000_000, count=200000)

    assert seen.get("handler_ctx") == base_ctx, ("handler ctx", seen)
    assert seen.get("wpp_ctx") == base_ctx, ("WPP_REPLY ctx", seen)
    assert seen.get("wpp_cmd") == 0x170, ("WPP_REPLY cmd", seen)
    assert seen.get("resume") == C.DISPATCH_RESUME_REPLIED_VA, ("resume target", seen)
    assert seen.get("ctx_word") == C.DISPATCH_NO_DEFERRED_REPLY, ("deferred-reply sentinel", seen)
    print(
        "PASS trampoline hands WPP_REPLY base ctx 0x%08x (dispatcher r4 0x%08x), "
        "sets no-deferred-reply, resumes at 0x%08x"
        % (base_ctx, r4, C.DISPATCH_RESUME_REPLIED_VA)
    )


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


def setup_gate_static_check(image, source):
    """Prove the pinned getter is the one the stock code uses as its setup gate."""
    def at(va, n):
        off = C.app_offset(va)
        return bytes(source[off : off + n])

    ram = struct.pack("<I", C.SETUP_STATE_RAM)
    assert at(C.SETUP_STATE, 12) == bytes.fromhex("014b1868704700bf") + ram
    assert at(C.SETUP_STATE_SET, 12) == bytes.fromhex("014b1860704700bf") + ram
    # Boot value from the .data load image: closed.
    assert struct.unpack("<I", at(C.DATA_LOAD_VA + C.SETUP_STATE_RAM - C.DATA_VA, 4))[0] == 1
    # The dispatcher (0x8033908) and the probe builder (0x80334da) call the getter;
    # the setup-mode runner opens the window on entry and closes it on exit.
    for site in (0x8033908, 0x80334DA):
        assert at(site, 4) == thumb_bl(site, C.SETUP_STATE), hex(site)
    for site, value in ((0x8022262, 0), (0x802228E, 1)):
        assert at(site - 2, 2) == bytes([value, 0x20]), hex(site)  # the runner loads `value` before the setter call
        assert at(site, 4) == thumb_bl(site, C.SETUP_STATE_SET), hex(site)
    off = C.app_offset(C.SETUP_STATE)
    assert image[off : off + 12] == source[off : off + 12]
    print("PASS setup-state getter/setter bytes, boot value and stock call sites")


def setup_gate_check(image, meta):
    host = b"yow.example.net"
    writes = {
        "op1 direct": tlv(1, bytes([1, len(host)]) + host),
        "op2 begin": tlv(2, bytes([0x42, 1, len(host)])),
        "op3 data": tlv(3, bytes([0x42, 0, 6]) + host[:6]),
        "op4 commit": tlv(4, bytes([0x42])),
    }

    # Closed window: every write operation returns status 4 and stores nothing.
    # Any non-zero state counts as closed.
    for state in (1, 2, 0xFFFFFFFF):
        for label, payload in writes.items():
            rig = Rig(image, meta, setup_state=state)
            r = parse(rig.call(payload))
            assert r["status"] == 4 and r["hostlen"] == 0, (label, state, r)
            assert rig.dblib == {}, (label, state, rig.dblib)
    print("PASS closed setup window rejects ops 1-4 with status 4, DBLIB untouched")

    # Open window writes; both read operations keep working after it closes.
    rig = Rig(image, meta, setup_state=0)
    r = parse(rig.call(writes["op1 direct"]))
    assert r["status"] == 0 and rig.dblib[2] == host + b"\x00", r
    rig.setup_state = 1
    assert read_back(rig) == host
    assert parse(rig.call(tlv(0)))["status"] == 0
    before = dict(rig.dblib)
    r = parse(rig.call(tlv(1, bytes([0, 9]) + b"evil.host")))
    assert r["status"] == 4 and rig.dblib == before, (r, rig.dblib)
    print("PASS open window writes; closed window still reads but cannot overwrite")

    # A transfer staged while open cannot be committed once the window closes.
    rig = Rig(image, meta, setup_state=0)
    assert parse(rig.call(writes["op2 begin"]))["status"] == 0
    for off in range(0, len(host), 6):
        chunk = host[off : off + 6]
        assert parse(rig.call(tlv(3, bytes([0x42, off, len(chunk)]) + chunk)))["status"] == 0
    rig.setup_state = 1
    r = parse(rig.call(writes["op4 commit"]))
    assert r["status"] == 4 and 2 not in rig.dblib and 0x1F0 not in rig.dblib, (r, rig.dblib)
    rig.setup_state = 0
    assert parse(rig.call(writes["op4 commit"]))["status"] == 0
    assert rig.dblib[2] == host + b"\x00"
    print("PASS staged transfer cannot commit after the window closes")


def main():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SOURCE
    source = path.read_bytes()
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

    # 6) Dispatch integration: the trampoline reaches the handler and WPP_REPLY
    # with the session base (r4 - 0x358), and suppresses the deferred reply.
    trampoline_check(image, meta)

    # 7) Physical setup-window gate on the write operations.
    setup_gate_static_check(image, source)
    setup_gate_check(image, meta)

    # 8) URL-scheme hook: emitted bytes, then behaviour through the real trampoline.
    scheme_static_check(image, meta, source)
    scheme_check(image, meta)

    print("\nAll WBS05S owner-handler emulation tests passed.")


if __name__ == "__main__":
    main()
