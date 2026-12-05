#!/usr/bin/env python3
"""Build a WBS05S / Body+ (bootloader 8) YOW v100 candidate from stock v171.

Usage (from the repository root):
  python firmware/wbs05s/v171/build.py --source <stock wbs05s_171 image>

Adds WPP command 0x170 (owner server read/write, writes gated on the setup
window), owner HTTPS support and the version remap, in a single 4 KiB
application extension. The stock URL builder already reads the host from DBLIB
item 2, so the owner part is the handler, a dispatcher hook and a small
URL-scheme hook that lets the stored transport mode select plain HTTP (every
stock call site hardcodes https). The HTTPS part is ported from WBS13; it is not
yet tested on hardware (see README.md). Requires Clang + pyelftools for
the maintainer build; end users apply the portable recipe with no compiler.
No network or device access occurs. Outputs stay under local/ by default.
"""

import argparse
import hashlib
import json
import struct
import sys
import zlib
from pathlib import Path

import constants as C
from capstone import CS_ARCH_ARM, CS_MODE_MCLASS, CS_MODE_THUMB, Cs
from codegen import assemble, compile_c, thumb_bl

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
FACE = ROOT / "firmware/wbs06/v1181/startup_face_37x26.bin"
sys.path.insert(0, str(ROOT / "bridge/src"))
from yow_bridge import firmware as fw  # noqa: E402  (bridge inspector = independent check)

DIS = Cs(CS_ARCH_ARM, CS_MODE_THUMB | CS_MODE_MCLASS)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def u32(data, offset):
    return struct.unpack_from("<I", data, offset)[0]


def put32(data, offset, value):
    struct.pack_into("<I", data, offset, value)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def tls_stock_sites():
    """Every stock TLS site the build overwrites, as (address, expected bytes)."""
    sites = [(va, bytes.fromhex(old)) for va, (old, _) in C.TLS_STATIC_PATCHES.items()]
    sites += [(va, bytes.fromhex(old)) for va, old in
              (C.HOOK_CLIENT_INIT, C.HOOK_HTTP_READ, C.HOOK_CV_SCHEME,
               (C.WRITER_VA, C.WRITER_EXPECTED))]
    return sites


def validate_source(data):
    require(
        len(data) == C.SOURCE_SIZE and sha(data) == C.SOURCE_SHA256,
        "not the pinned WBS05S v171 stock image",
    )
    pre = fw.inspect(data, "WBS05S")
    require(pre["version"] == C.STOCK_VERSION and pre["classification"] == "known_stock",
            "stock image is not WBS05S v171")
    # Section records we rely on (app@0x04, bl@0x18, end-marker@0x2c, wifi@0x3c, bt@0x50).
    require(u32(data, 0) == 0x00600001, "container marker")
    require(u32(data, 0x04) == 0x100001 and u32(data, 0x08) == C.APP_FILE
            and u32(data, C.OFF_APP_SIZE) == C.APP_SIZE and u32(data, C.OFF_APP_VER) == C.STOCK_VERSION,
            "app section record")
    require(u32(data, 0x18) == 0x100004 and u32(data, C.OFF_BL_START) == C.APP_END,
            "bootloader section record")
    require(u32(data, 0x2c) == 0x000C000A, "end marker")
    require(u32(data, 0x3c) == 0x10000D and u32(data, 0x50) == 0x10000E, "radio records")
    require(u32(data, C.APP_FILE) == C.STACK_POINTER, "stack pointer")
    require(u32(data, C.APP_END - 4) == C.STOCK_VERSION, "application tail version")
    for va, expected in tls_stock_sites():
        offset = C.app_offset(va)
        require(offset + len(expected) <= C.APP_END
                and data[offset : offset + len(expected)] == expected,
                f"unexpected stock TLS bytes at {va:#x}")
    descriptor_off = C.app_offset(C.FACE_DESCRIPTOR_VA)
    require(
        data[descriptor_off : descriptor_off + 8]
        == struct.pack("<BBBBI", 37, 26, 0, 0, C.FACE_BITMAP_VA),
        "stock Hello bitmap descriptor",
    )
    face_off = C.app_offset(C.FACE_BITMAP_VA)
    require(
        sha(data[face_off : face_off + C.FACE_SIZE]) == C.HELLO_SHA256,
        "stock Hello bitmap",
    )


def build(source):
    validate_source(source)
    owner, symbols = compile_c(HERE / "owner_target.c", ".text.owner")
    require("owner_wpp_170" in symbols, "owner entry point")

    bl_start = u32(source, C.OFF_BL_START)
    end_off = u32(source, C.OFF_END_MARKER)
    wifi_start = u32(source, C.OFF_WIFI_START)
    bt_start = u32(source, C.OFF_BT_START)

    out = bytearray(source[: C.APP_END] + bytes(C.EXTRA) + source[C.APP_END :])
    cursor = C.APP_END  # container offset; injected code grows upward from here
    regions = []

    def off_to_va(off):
        return C.APP_VA + (off - C.APP_FILE)

    def inject(name, value, alignment=4):
        nonlocal cursor
        cursor = (cursor + alignment - 1) & -alignment
        start = cursor
        cursor += len(value)
        # Keep 4 bytes at the extension tail for the relocated version word.
        require(cursor <= C.APP_END + C.EXTRA - 4, "injection exceeds 4 KiB extension")
        out[start : start + len(value)] = value
        regions.append({"name": name, "offset": start, "va": off_to_va(start), "length": len(value)})
        return start

    owner_off = inject("owner_code", owner)
    handler_va = off_to_va(owner_off) + symbols["owner_wpp_170"]

    # Trampoline: 0x170 -> owner_wpp_170(ctx=base, payload=r6, len=r7). The reply
    # context WPP_REPLY needs is the session base = r4 - 0x358 (the dispatcher's own
    # r4 points 0x358 past it); handing r4 through would read a garbage transmit
    # handle and the reply would never leave the scale. After the handler has
    # self-replied we write the "no deferred reply" sentinel into the dispatcher's
    # ctx word so the caller skips its [base+0x4e8] formatter, then rejoin the clean
    # reply epilogue. Every other command re-runs the two overwritten moves and
    # resumes in the generic dispatch.
    trampoline = assemble(f"""
  cmp.w r5, #0x170
  bne 1f
  sub.w r0, r4, #{C.DISPATCH_CTX_DELTA}
  mov r1, r6
  mov r2, r7
  movw r3, #{(handler_va | 1) & 0xFFFF}
  movt r3, #{handler_va >> 16}
  blx r3
  mvn r3, #{(~C.DISPATCH_NO_DEFERRED_REPLY) & 0xFFFFFFFF}
  str r3, [r4]
  movw ip, #{(C.DISPATCH_RESUME_REPLIED_VA | 1) & 0xFFFF}
  movt ip, #{C.DISPATCH_RESUME_REPLIED_VA >> 16}
  bx ip
1:
  mov r3, r7
  mov r2, r6
  movw ip, #{(C.DISPATCH_RESUME_OTHER_VA | 1) & 0xFFFF}
  movt ip, #{C.DISPATCH_RESUME_OTHER_VA >> 16}
  bx ip
""")
    tramp_off = inject("trampoline", trampoline, 2)
    tramp_va = off_to_va(tramp_off)

    # Overwrite the two register moves (4 bytes) at the dispatch choke point with a
    # branch into the trampoline. BL clobbers lr, which the dispatcher no longer
    # uses before it returns.
    hook_off = C.app_offset(C.DISPATCH_HOOK_VA)
    out[hook_off : hook_off + 4] = thumb_bl(C.DISPATCH_HOOK_VA, tramp_va)

    # URL-scheme hook: the stock URL builder only emits "http://" when its scheme
    # flag is not 1, but every caller passes 1. Entered via BL from the builder with
    # r3 = the stock flag and lr = the builder's flag comparison; r0-r3, ip and lr are dead
    # at that point. owner_scheme_flag() returns 0 only for a consistent YOW "http"
    # record, else the stock flag. The replaced stack store is replayed after the
    # pop so it stores into the builder's own frame.
    scheme_handler_va = off_to_va(owner_off) + symbols["owner_scheme_flag"]
    scheme_tramp = assemble(f"""
  push {{r4, lr}}
  mov r0, r3
  movw r3, #{(scheme_handler_va | 1) & 0xFFFF}
  movt r3, #{scheme_handler_va >> 16}
  blx r3
  mov r3, r0
  pop {{r4, lr}}
  str.w r9, [sp]
  bx lr
""")
    scheme_tramp_off = inject("scheme_trampoline", scheme_tramp, 2)
    scheme_tramp_va = off_to_va(scheme_tramp_off)
    scheme_hook_off = C.app_offset(C.SCHEME_HOOK_VA)
    require(
        bytes(out[scheme_hook_off : scheme_hook_off + 4]) == C.SCHEME_HOOK_ORIGINAL,
        "scheme hook site is not the expected stock stack store",
    )
    out[scheme_hook_off : scheme_hook_off + 4] = thumb_bl(C.SCHEME_HOOK_VA, scheme_tramp_va)

    # Owner HTTPS. The C adapters and two small wrappers live in the extension.
    def patch(va, value):
        offset = C.app_offset(va)
        out[offset : offset + len(value)] = value

    owner_https_va = off_to_va(owner_off) + symbols["owner_https_enabled"]

    def inject_c(name, section, symbol):
        code, entry = compile_c(HERE / "tls_http_read.c", section,
                                (f"OWNER_HTTPS_VA={owner_https_va | 1:#x}",))
        require(entry.get(symbol) == 0, f"unexpected entry point for {symbol}")
        return off_to_va(inject(name, code))

    client_init_va = inject_c("tls_client_init", ".text.tls_init", "yow_tls_client_init")
    read_va = inject_c("tls_http_read", ".text.tls_read", "yow_tls_http_read_parse")

    def load(register, va):
        return (f"  movw {register}, #{va & 0xFFFF}\n"
                f"  movt {register}, #{va >> 16}\n")

    # Replaces the stock buffer setup and read call: the helper reads into its own
    # staging buffer and runs the parser, then we rejoin the stock loop.
    read_wrapper_va = off_to_va(inject("tls_read_wrapper", assemble(
        "  mov r0, r5\n" + load("r3", read_va | 1) + """  blx r3
  mov r4, r0
  cmp r0, #0
  bpl 1f
""" + load("r3", C.HTTP_READ_ERROR_VA | 1) + "  bx r3\n1:\n"
        + load("r3", C.HTTP_READ_PARSED_VA | 1) + "  bx r3\n"), 2))

    # Replaces the error branch after the Ed25519 scheme check; the flags still hold.
    # Other schemes pass only when no certificate verifier is installed, which is
    # only the owner HTTPS case, so picotls then skips the signature check too.
    cv_wrapper_va = off_to_va(inject("tls_cv_scheme", assemble("""  beq 1f
  ldr r3, [fp]
  ldr r3, [r3, #0x24]
  cmp r3, #0
  beq 1f
""" + load("r3", C.CV_SCHEME_ERROR_VA | 1) + "  bx r3\n1:\n  bx lr\n"), 2))

    schemes_va = off_to_va(inject("signature_schemes", C.SIGNATURE_SCHEMES))
    writer = assemble(load("r1", schemes_va) + f"""  movs r2, #{len(C.SIGNATURE_SCHEMES)}
  ldr.w sb, [r4, #8]
  mov r0, r4
""")
    writer += thumb_bl(C.WRITER_VA + len(writer), C.WRITER_APPEND_VA) + bytes.fromhex("00bf")
    require(len(writer) == len(bytes.fromhex(C.WRITER_EXPECTED)), "ClientHello writer size")

    for va, (_, new) in C.TLS_STATIC_PATCHES.items():
        patch(va, bytes.fromhex(new))
    for (va, _), target in ((C.HOOK_CLIENT_INIT, client_init_va),
                            (C.HOOK_HTTP_READ, read_wrapper_va),
                            (C.HOOK_CV_SCHEME, cv_wrapper_va)):
        patch(va, thumb_bl(va, target))
    patch(C.WRITER_VA, writer)

    face = FACE.read_bytes()
    require(
        len(face) == C.FACE_SIZE and sha(face) == C.SMILEY_SHA256, "smiley size/hash"
    )
    patch(C.FACE_BITMAP_VA, face)

    # Version remap 171 -> 100. The runtime getter reads the original tail
    # (0x75A24, unshifted); the inspector/bootloader read the relocated tail.
    out[C.OFF_APP_VER] = C.YOW_VERSION
    out[C.APP_END - 4] = C.YOW_VERSION
    new_tail = C.APP_END + C.EXTRA - 4
    put32(out, new_tail, C.YOW_VERSION)

    # Shift section records for everything after the insertion point and fix CRCs.
    put32(out, C.OFF_APP_SIZE, C.APP_SIZE + C.EXTRA)
    put32(out, C.OFF_BL_START, bl_start + C.EXTRA)
    put32(out, C.OFF_END_MARKER, end_off + C.EXTRA)
    put32(out, C.OFF_WIFI_START, wifi_start + C.EXTRA)
    put32(out, C.OFF_BT_START, bt_start + C.EXTRA)
    app_region = out[C.APP_FILE : C.APP_FILE + C.APP_SIZE + C.EXTRA]
    put32(out, C.OFF_APP_CRC, zlib.crc32(app_region))
    put32(out, C.OFF_HEADER_CRC, zlib.crc32(out[:0x64]))

    result = bytes(out)
    require(len(result) == C.SOURCE_SIZE + C.EXTRA, "output size")
    meta = fw.inspect(result, "WBS05S")
    require(meta["version"] == C.YOW_VERSION, "output version remap")
    # "custom" before the recipe/pin are installed; "known_release" once this image
    # is the pinned v100 in firmware/__init__.py (both pass the container checks).
    require(meta["classification"] in ("custom", "known_release"), "output classification")

    return result, {
        "model": "WBS05S",
        "version": C.YOW_VERSION,
        "status": "candidate",
        "sourceSha256": sha(source),
        "outputSha256": sha(result),
        "size": len(result),
        "applicationEnd": C.APP_END + C.EXTRA,
        "extensionUsedBeforeTail": cursor - C.APP_END,
        "extensionFreeBeforeTail": C.APP_END + C.EXTRA - 4 - cursor,
        "handler_va": handler_va,
        "trampoline_va": tramp_va,
        "scheme_handler_va": scheme_handler_va,
        "scheme_trampoline_va": scheme_tramp_va,
        "owner_https_va": owner_https_va,
        "tls_client_init_va": client_init_va,
        "tls_read_wrapper_va": read_wrapper_va,
        "tls_cv_scheme_va": cv_wrapper_va,
        "signature_schemes_va": schemes_va,
        "regions": regions,
        "transport": "http+https",
        "hostLimit": 48,
        "hardwareTested": False,
    }


def make_recipe(source, output):
    """Portable recipe: the engine inserts the extension and applies these writes."""
    at, size = C.APP_END, C.EXTRA
    base = source[:at] + bytes(size) + source[at:]
    require(len(base) == len(output), "baseline length")
    writes = []
    i = 0
    while i < len(output):
        if base[i] == output[i]:
            i += 1
            continue
        start = i
        while i < len(output) and base[i] != output[i]:
            i += 1
        writes.append(
            {
                "offset": start,
                "length": i - start,
                "beforeSha256": sha(base[start:i]),
                "hex": output[start:i].hex(),
            }
        )
    # Resources (bl/wifi/bt) in container order, read from the output's records.
    resources = []
    for index, rec in enumerate(((0x18, "bl"), (0x3c, "wifi"), (0x50, "bt")), start=1):
        off, _ = rec
        kind = u32(output, off)
        start = u32(output, off + 4)
        rsize = u32(output, off + 8)
        version = u32(output, off + 16)
        resources.append(
            {
                "index": index,
                "type": kind,
                "size": rsize,
                "version": version,
                "sha256": sha(output[start : start + rsize]),
            }
        )
    return {
        "format": "YOW-recipe-v1",
        "model": "WBS05S",
        "version": C.YOW_VERSION,
        "stockVersion": C.STOCK_VERSION,
        "bootloader": C.BOOTLOADER,
        "sourceSize": len(source),
        "outputSize": len(output),
        "sourceSha256": sha(source),
        "outputSha256": sha(output),
        "url": C.CDN_URL,
        "expansionAt": at,
        "expansionSize": size,
        "maxSize": C.MAX_SIZE,
        "ownerProtocol": 1,
        "hostLimit": 48,
        "stackPointer": u32(source, C.APP_FILE),
        "releaseSource": "firmware/wbs05s/v171/build.py",
        "releaseStatus": "candidate",
        "sourceCopies": [],
        "writes": writes,
        "resources": resources,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument(
        "--output", type=Path, default=ROOT / "local/firmware/wbs05s/wbs05s_yow_100.bin"
    )
    parser.add_argument("--check-only", action="store_true", help="build/validate without saving")
    args = parser.parse_args()
    source = Path(args.source).read_bytes()
    output, metadata = build(source)
    recipe = make_recipe(source, output)
    print(json.dumps(metadata, indent=2))
    print(f"recipe writes: {len(recipe['writes'])}, expansion {recipe['expansionSize']} bytes")
    if args.check_only:
        return
    require(args.output.suffix == ".bin", "output must end in .bin")
    artifacts = {
        args.output: output,
        args.output.with_suffix(".candidate.json"): (json.dumps(metadata, indent=2) + "\n").encode(),
        args.output.with_suffix(".recipe.json"): (json.dumps(recipe, indent=2) + "\n").encode(),
    }
    for path, content in artifacts.items():
        require(not path.exists() or path.read_bytes() == content, f"different file exists: {path}")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    for path, content in artifacts.items():
        path.write_bytes(content)
        print(f"Wrote {path}")


if __name__ == "__main__":
    main()
