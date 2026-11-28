# WBS05S / Body+ (bootloader 8) v171 analysis

**Assessment: the WBS05S supports the same owner-server mechanism as the other
YOW models.** Its earlier patch set was TLS/cert-only, so it had no BLE command
to set the sync server and could only be redirected by DNS. The v100 candidate
here adds that command, so the scale is pointed at a YOW server by a Bluetooth
owner write — no DNS redirect.

## Why DNS redirect was previously required

Every other supported model ships an `owner_target.c` injection hooked onto WPP
command `0x170`, which writes the chosen host into stock **DBLIB item 2** (the
item the firmware reads to build its sync URL). That injection was never built
for WBS05S, so `owner_firmware` was empty and the only way to redirect the scale
was DNS. This directory adds the injection; nothing about the hardware prevented
it.

## Load base

The application runs at **`0x08004000`** (the first 16 KiB is the bootloader) and
is stored at container offset `0x68`:

    container_offset = 0x68 + runtime_va - 0x08004000

A prior analysis assumed base `0x08010000`; at that base no string resolved a
literal-pool reference, which stalled the earlier search. Every address below was
located at `0x08004000`, where each URL/host string has exactly one reference.

## Stock mechanism (confirmed by disassembly)

- Host reader `0x08036c28`: `DB_GET(item=2, buf, 64)`, strips `:80`, and checks a
  beta/redirect flag in item `0xd1` with a hardcoded `ws.withings.net` fallback.
- URL builder `0x08036d94`: formats `https://%s/%s` / `http://%s/%s` from item 2;
  transport is a session flag (the stock sync uses HTTPS, which is why the TLS
  patches exist). Writing item 2 is therefore sufficient to redirect the scale.
- Typed DBLIB accessors: `DB_GET 0x080211f8`, `DB_SET 0x08021164` (`id, buf, len`
  → 0 on success), 0x94 apart — the WBS05 pair is 0x90 apart.
- WPP dispatcher `0x080338ac`: a cmp-chain (command `r5`; ctx `r4`, payload `r6`,
  length `r7`). Stock has **no `0x170`** handler. Reply path: `REPLY_INIT 0x8059aca`
  (zeroes `[0,0xC0)`, sets length word at `0xC0` to 5; data at `reply[5]`),
  `WPP_REPLY 0x80330e8 (ctx, cmd, struct, flag)` sends `[5 .. length)`.

## The v100 candidate

A single 4 KiB application extension (inserted at the app end, container
`0x75a28`) carrying `owner_wpp_170` and a dispatcher trampoline, plus the existing
TLS/cert patches and the 171→100 version remap. The trampoline replaces
two register moves at the dispatch choke point `0x080338e4` with a branch: for
`0x170` it calls the handler and resumes at the generic "parsed OK" epilogue; for
every other command it re-runs the two moves and resumes. Writes require an
authenticated session (the dispatcher only reaches `0x170` after the factory
handshake), which replaces WBS05's physical-setup gate — the scale is already set
up when YOW points it at a new server.

| Property | Candidate |
| --- | --- |
| Output | `local/firmware/wbs05s/wbs05s_yow_100.bin` |
| Version | 100 (section record, app tail, relocated tail) |
| Length | 987,696 bytes (983,600 stock + 4,096 extension) |
| SHA-256 | `d8e9f5d5b71f8b5301202dae107a1dccda987385a6c8bf30cfb8918e97c40691` |
| Extension used / free | 3,134 / 958 bytes |
| Compilation | Apple Clang, Cortex-M4 Thumb, soft ABI, `-Oz` |

The bundled [`WBS05S.json`](../../../bridge/src/yow_bridge/firmware/recipes/WBS05S.json)
recipe reproduces this image through the normal bridge engine: it inserts the
4 KiB extension and applies the literal writes, with no compiler. Choose
**Body+ (WBS05S)** in Firmware Bridge, generate, flash with `FLASH`, then use
**Save Server On Scale** (now enabled) to point the scale at the YOW server over
HTTPS. Hardware qualification of the owner path is still pending.

## Build and verify

```sh
local/.venv/bin/pip install -r firmware/wbs05s/v171/requirements.txt
local/.venv/bin/python firmware/wbs05s/v171/test_owner_target.py <stock wbs05s_171.bin>
local/.venv/bin/python firmware/wbs05s/v171/build.py --source <stock wbs05s_171.bin> --check-only
```

`test_owner_target.py` runs the actual compiled handler in a Unicorn emulator with
synthetic DBLIB/reply stubs, driving the same staged-write/read protocol the
bridge speaks: it confirms the host is written to DBLIB item 2, reads it back, and
checks the withings.net and 48-byte guards and a failed persist. `build.py`
asserts the stock preimage, recomputes the container CRCs, and requires the bridge
inspector to classify the result as v100. Clang is needed only for the maintainer
build; end users apply the portable recipe with no compiler.

Addresses above are runtime addresses. For the application, file offset within
`v171_app.bin` = runtime address − `0x08004000`; container offset = that + `0x68`.
