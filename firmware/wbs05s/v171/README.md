# WBS05S / Body+ (bootloader 8) v171 analysis

**Assessment: the WBS05S supports the same owner-server mechanism as the other
YOW models, over plain HTTP.** The v100 candidate here adds the Bluetooth
command that points the scale at a YOW server. HTTPS sync does not work yet (see
[HTTPS](#https-does-not-work-yet)).

## Exact stock image

- Model: **WBS05S**, Bluetooth name **Body+** (a later Body+ than WBS05).
- Application: **171**; the section record and application-tail word agree.
- Bundled bootloader: **8**.
- Application build string timestamp: **2024-06-13 17:36:15+02:00**.
- Download: <http://cdnfw.withings.net/wbs05s/wbs05s_171_jm1oTs.bin>.
- Length: **983,600 bytes**.
- SHA-256: `70cba1120995f65ff2d2efb7a7b2aae397b759632fd16ec666403a1de917df2a`.

```sh
mkdir -p local/firmware/wbs05s
curl -fsSL -o local/firmware/wbs05s/wbs05s_171_jm1oTs.bin \
  http://cdnfw.withings.net/wbs05s/wbs05s_171_jm1oTs.bin
shasum -a 256 local/firmware/wbs05s/wbs05s_171_jm1oTs.bin
```

Use this package as the only build and test source. `local/` is ignored by Git;
no vendor firmware or device credentials are included in this directory.

### Container layout

This is not the legacy WBS05 container. A `0x00600001` marker at offset 0 is
followed by 20-byte section records (kind, start, size, CRC-32, version), a
16-byte end marker (`0x000C000A`) at `0x2c` and a CRC-32 over bytes `0`–`0x63`
at `0x64`. A 64-byte trailer follows the last section. The inspector
(`inspect_wbs05s` in the bridge) checks the header and section CRCs and the
application identity, and requires the bootloader and radio sections to match
the stock baseline.

| Component | Record | File offset | Length | Version | CRC-32 |
| --- | --- | --- | --- | --- | --- |
| Application | `0x04` | `0x68` | `0x759c0` (481,728) | 171 | `7a5357bf` |
| Bootloader | `0x18` | `0x75a28` | `0x4000` (16,384) | 8 | `44830a96` |
| Wi-Fi firmware | `0x3c` | `0x79a28` | `0x6ac94` (437,396) | 0 | `2abeec19` |
| Bluetooth firmware | `0x50` | `0xe46bc` | `0xbb34` (47,924) | 0 | `90ff630a` |

## Load base

The application runs at **`0x08004000`** (the first 16 KiB is the bootloader) and
is stored at container offset `0x68`:

    container_offset = 0x68 + runtime_va - 0x08004000

At this base each URL/host string has exactly one literal-pool reference.

## Stock mechanism (confirmed by disassembly)

- Host reader `0x08036c28`: `DB_GET(item=2, buf, 64)`, strips `:80`, and checks a
  beta/redirect flag in item `0xd1` with a hardcoded `ws.withings.net` fallback.
- URL builder `0x08036d94`: formats `https://%s/%s` or `http://%s/%s` from item 2,
  chosen by a scheme-flag argument (compared with 1 at `0x08036dee`; `1` = https).
  **All 12 stock call sites pass the literal `1`**, so the stock sync is always
  HTTPS. Writing item 2 is enough to redirect the scale, but not to change its
  scheme.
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

- Setup state: getter `0x08010cac` reads a global at `0x200005bc`; the setter is
  `0x08010cb8`. `.data` initialises it to **1**. The setup-mode runner at
  `0x08022234` stores **0** on entry and **1** on exit. The stock dispatcher,
  probe builder (`0x080334da`) and advertisement builder (`0x0801d85a`) read it.
  These match WBS05's getter `0x1a1b4` and its callers one for one.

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

**Setup-window gate.** Operations 1–4 (direct and staged writes) require the
setup-state getter to return 0 and otherwise answer status 4, as on WBS05. Reads
(operations 0 and 5) are not gated by the handler. The dispatcher alone is not
enough: outside setup mode it still admits a session that completed the
factory-secret handshake (state 2, set at `0x0803344e`), and that secret is sent
in the probe reply while the window is open. The bridge performs no such
handshake, so it is expected to need setup mode already.

**URL-scheme hook.** The 4-byte stack store at `0x08036dea` (between the flag
load and the flag comparison) becomes a `bl` to a trampoline that calls
`owner_scheme_flag(flag)`. It returns `0` (so the builder emits `http://…`) only
when a valid YOW owner record selects http **and** DBLIB item 2 still equals the
record's host; otherwise it returns the stock flag (https), so a stale or corrupt
record can never force plaintext. The bridge and web app preselect HTTP for this
model.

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
**Body+ (WBS05S)** in Firmware Bridge, generate, flash with `FLASH`, then, with
the scale in setup mode, use **Save Server On Scale** with **HTTP**. The server
must accept plain HTTP on port 80 for that hostname. HTTP sync is not encrypted:
anyone on the network path can read and alter it.

## HTTPS does not work yet

Do not select HTTPS. Two independent obstacles remain:

1. **ClientHello offers Ed25519 only.** A packet capture showed TLS 1.3,
   `TLS_CHACHA20_POLY1305_SHA256`, x25519, `max_fragment_length` 512 and a
   `signature_algorithms` list of ed25519 only. A server with an ECDSA or RSA
   certificate (including Cloudflare) answers with `handshake_failure` (alert
   40). By disassembly, the writer at `0x0803bb02` appends that single scheme.
2. **The root-CA check is still active.** By disassembly, HTTPS client
   initialisation installs a certificate verifier (`0x0801ec60`, called from
   `0x0804b714`) that checks the chain against a built-in root CA, and the call
   at `0x0803d37a` is not patched. A YOW server's certificate is therefore
   expected to be rejected **even with an Ed25519 key**. This has not been tested
   against a server.

The TLS patches in this image skip the `CertificateVerify` check and raise the
record limit; on their own they do not make HTTPS usable. The rest of this
section is read in disassembly; no port has been built or run.

For any server, a port needs:

- WBS05's signature-scheme list in place of the single-scheme writer at
  `0x0803bb02`;
- a skip of the certificate callback at `0x0803d37a`.

For a server that does not accept `max_fragment_length` (Go's `crypto/tls`, and
so Traefik and Caddy, has no support for it), it also needs:

- acceptance of the declined extension (check at `0x0803d0f4`);
- larger records on the HTTP receive path. The stock reader at `0x0804bb60`
  rejects any record longer than 534 bytes including its 5-byte header
  (`Record too big !`). It rejects rather than overruns, so WBS05's
  `tls_http_read.c`, written for a different reader, cannot be reused unchanged.

The handshake loop at `0x0804b9c8` passes input to picotls in chunks of up to 534
bytes, so that buffer does not limit the size of handshake records.

## Hardware status

- **Confirmed on hardware, with an earlier v100 build that had no setup-window
  gate:** the `0x170` owner write and readback over BLE, and a weigh-in synced to
  a YOW server over plain HTTP.
- **Confirmed (packet capture):** the ClientHello contents listed above.
- **Not yet tested on hardware:** the setup-window gate, the image in the table
  above, an update from the earlier v100 build to this one, and the HTTP
  preselection in the web app with a real scale. This image needs a fresh OTA and
  re-test (owner write in setup mode, readback, HTTP weigh-in sync).
- Both the earlier and the current build report firmware **100**, so the version
  alone does not show which one is running.

## Build and verify

From the repository root, with the stock package downloaded as above:

```sh
python3 -m venv local/.venv
local/.venv/bin/pip install -r firmware/wbs05s/v171/requirements.txt
local/.venv/bin/python firmware/wbs05s/v171/test_owner_target.py local/firmware/wbs05s/wbs05s_171_jm1oTs.bin
local/.venv/bin/python firmware/wbs05s/v171/build.py --source local/firmware/wbs05s/wbs05s_171_jm1oTs.bin --check-only
YOW_TEST_FIRMWARE_DIR="$PWD/local/firmware" PYTHONPATH=bridge/src local/.venv/bin/python -m unittest bridge.tests.test_firmware
```

Without `--check-only` the builder also writes the image, its metadata and a
`.recipe.json` beside `--output`; copy that recipe to the bridge's
`recipes/WBS05S.json` and update the pin in `RELEASES`. It never overwrites a
different existing file. The unittest command's all-model release test also needs
the other models' private images and errors without them.

`test_owner_target.py` runs the actual compiled handler in a Unicorn emulator with
synthetic DBLIB/reply stubs, driving the same staged-write/read protocol the
bridge speaks: it confirms the host is written to DBLIB item 2, reads it back, and
checks the withings.net and 48-byte guards and a failed persist. The stock
setup-state getter runs unstubbed for the open and closed gate cases. It also
drives both trampolines as the stock code enters them: the reply context, the
no-deferred-reply sentinel and resume target, and the scheme hook (register/stack
discipline, stale-record fallbacks). It does not emulate Bluetooth, the setup-mode
runner or networking. `build.py` asserts the stock preimage, recomputes the
container CRCs, and requires the bridge inspector to classify the result as v100.
Clang is needed only for the maintainer build; end users apply the portable recipe
with no compiler.

Addresses above are runtime addresses. For the application, container file
offset = runtime address − `0x08004000` + `0x68`.
