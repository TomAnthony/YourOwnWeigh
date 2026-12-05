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
- URL builder `0x08036d94`: formats `https://%s/%s` or `http://%s/%s` from item 2,
  chosen by a scheme-flag argument (compared with 1 at `0x08036dee`; `1` = https).
  **All 12 stock call sites pass the literal `1`**, so the stock sync is always
  HTTPS, which is why the TLS patches exist. Writing item 2 is therefore enough to
  redirect the scale, but not to change its scheme.
- URL parser `0x080241dc`: derives the connection's TLS flag and default port from
  the scheme (`https` → flag 1, port 443; `http` → flag 0, port 80). The connection
  layer (`0x0804b6d4` / `0x0804b7d0`) keys off that flag and has a complete
  plaintext TCP path, so an `http://` URL needs no other change.
- Typed DBLIB accessors: `DB_GET 0x080211f8`, `DB_SET 0x08021164` (`id, buf, len`
  → 0 on success), 0x94 apart — the WBS05 pair is 0x90 apart.
- WPP dispatcher `0x080338ac`: a cmp-chain (command `r5`; ctx `r4`, payload `r6`,
  length `r7`). Stock has **no `0x170`** handler. Reply path: `REPLY_INIT 0x8059aca`
  (zeroes `[0,0xC0)`, sets length word at `0xC0` to 5; data at `reply[5]`),
  `WPP_REPLY 0x80330e8 (ctx, cmd, struct, flag)` sends `[5 .. length)`.

## The v100 candidate

A single 4 KiB application extension (inserted at the app end, container
`0x75a28`) carrying `owner_wpp_170`, `owner_scheme_flag` and two trampolines, plus
the existing TLS/cert patches and the 171→100 version remap.

**Dispatcher hook.** The trampoline replaces two register moves at the
dispatch choke point `0x080338e4` with a branch. For `0x170` it calls the handler
with the WPP session **base** (`r4 - 0x358`), then writes the "no deferred reply"
sentinel (`-1`) to the dispatcher's ctx word and rejoins the reply epilogue at
`0x08033a98`; every other command re-runs the two moves and resumes. The base
matters: the dispatcher is entered with `r4 = base + 0x358`, while the transmit
handle (`+0x300`), reply state (`+0x354`) and response buffer (`+0x360`) that
`WPP_REPLY` uses live on the base. Handing it `r4` directly reads a garbage
transmit handle and the reply is silently dropped (a clean timeout on hardware).
Writes require an authenticated session (the dispatcher only reaches `0x170` after
the factory handshake), which replaces WBS05's physical-setup gate.

**URL-scheme hook.** The 4-byte stack store at `0x08036dea` (between the flag
load and the flag comparison) becomes a `bl` to a trampoline that calls
`owner_scheme_flag(flag)`. It returns `0` (so the builder emits `http://…`) only
when a valid YOW owner record selects http **and** DBLIB item 2 still equals the
record's host; otherwise it returns the stock flag, so https stays the default and
a stale or corrupt record can never force plaintext.

| Property | Candidate |
| --- | --- |
| Output | `local/firmware/wbs05s/wbs05s_yow_100.bin` |
| Version | 100 (section record, app tail, relocated tail) |
| Length | 987,696 bytes (983,600 stock + 4,096 extension) |
| SHA-256 | `ae78e8863ef5ae8fef4dced31345eb1ab4f6f9346a4b8c9c1b5ed7def48ac484` |
| Extension used / free | 3,436 / 656 bytes |
| Compilation | Apple Clang 17.0.0, Cortex-M4 Thumb, soft ABI, `-Oz` |

The bundled [`WBS05S.json`](../../../bridge/src/yow_bridge/firmware/recipes/WBS05S.json)
recipe reproduces this image through the normal bridge engine: it inserts the
4 KiB extension and applies the literal writes, with no compiler. Choose
**Body+ (WBS05S)** in Firmware Bridge, generate, flash with `FLASH`, then use
**Save Server On Scale** (now enabled) to point the scale at the YOW server over
HTTPS (default) or plain HTTP.

## Hardware status

- **Confirmed:** the `0x170` owner write and readback work over BLE (after the
  session-base fix above).
- **Confirmed (packet capture):** the scale's TLS client offers TLS 1.3 only,
  `TLS_CHACHA20_POLY1305_SHA256`, x25519, `max_fragment_length` 512, and a
  `signature_algorithms` list of **ed25519 only**. A server with an ECDSA or RSA
  certificate answers with `handshake_failure` (alert 40) before sending its
  certificate. The patches make the scale *accept* any certificate, but it still
  *advertises* ed25519-only, so an https server needs an Ed25519 key.
- **Pending:** the plaintext HTTP path and an end-to-end weigh-in sync. HTTP needs a
  server that accepts plain HTTP on port 80 for the scale's host.

## Build and verify

```sh
local/.venv/bin/pip install -r firmware/wbs05s/v171/requirements.txt
local/.venv/bin/python firmware/wbs05s/v171/test_owner_target.py <stock wbs05s_171.bin>
local/.venv/bin/python firmware/wbs05s/v171/build.py --source <stock wbs05s_171.bin> --check-only
```

`test_owner_target.py` runs the actual compiled handler in a Unicorn emulator with
synthetic DBLIB/reply stubs, driving the same staged-write/read protocol the
bridge speaks: it confirms the host is written to DBLIB item 2, reads it back, and
checks the withings.net and 48-byte guards and a failed persist. It also drives
both trampolines as the stock code enters them: the reply context, the no-deferred
-reply sentinel and resume target, and the scheme hook (register/stack discipline,
stale-record fallbacks). `build.py`
asserts the stock preimage, recomputes the container CRCs, and requires the bridge
inspector to classify the result as v100. Clang is needed only for the maintainer
build; end users apply the portable recipe with no compiler.

Addresses above are runtime addresses. For the application, file offset within
`v171_app.bin` = runtime address − `0x08004000`; container offset = that + `0x68`.
