# WBS05S / Body+ (bootloader 8) v171 analysis

**Assessment: the WBS05S supports the same owner-server mechanism as the other
YOW models.** The v100 candidate here adds the Bluetooth command that points the
scale at a YOW server, over plain HTTP or HTTPS. Both are now confirmed on
hardware (see [HTTPS](#https)).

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
`0x75a28`) carrying `owner_wpp_170`, `owner_scheme_flag`, two trampolines and the
[HTTPS](#https) adapters, plus a few patches to the stock TLS code and the
171→100 version remap.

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
record can never force plaintext. The bridge and web app preselect HTTPS for
this model, as for the others; choosing HTTP is still available and is not
encrypted.

| Property | Candidate |
| --- | --- |
| Output | `local/firmware/wbs05s/wbs05s_yow_100.bin` (default `--output`) |
| Version | 100 (section record, app tail, relocated tail) |
| Length | 987,696 bytes (983,600 stock + 4,096 extension) |
| SHA-256 | `09522bfa560739ce43d976076562f1324046948540092dc92830e73a38b4751e` |
| Application CRC-32 | `b28163be` |
| Extension used / free | 3,702 / 390 bytes |
| Compilation | Apple Clang 17.0.0, Cortex-M4 Thumb, soft ABI, `-Oz` |

The bundled [`WBS05S.json`](../../../bridge/src/yow_bridge/firmware/recipes/WBS05S.json)
recipe reproduces this image through the normal bridge engine: it inserts the
4 KiB extension and applies the literal writes, with no compiler. Choose
**Body+ (WBS05S)** in Firmware Bridge, generate, flash with `FLASH`, then, with
the scale in setup mode, use **Save Server On Scale** with **HTTP** or
**HTTPS**. For HTTP the server must accept plain HTTP on port 80 for that
hostname, and the sync is not encrypted: anyone on the network path can read
and alter it. For HTTPS (port 443) the server's certificate is not
authenticated (see the caveat under [HTTPS](#https)); both are now confirmed
on hardware.

## Startup artwork

The Hello bitmap at runtime `0x8077803` (file `0x7386b`) is 148 bytes, 37 × 26
pixels, and matches the WBS06/WBS05 source bitmap exactly (same SHA-256). Its
descriptor is at `0x8062840` (file `0x5e8a8`): `(37, 26, 0, 0)` followed by a
pointer word equal to the bitmap's own address. Found by scanning the stock
app for both the exact bitmap bytes and the descriptor pattern; each is a
unique match. The build reuses the same-size WBS06 smiley replacement; no
additional rendering code or expanded artwork storage is necessary.

## HTTPS

Ported from WBS13 v1311, whose TLS client matches this one: the same one-scheme
writer, `max_fragment_length` check, record reader limit and receive call.

Stock v171 cannot use an ordinary server: its ClientHello offers Ed25519 only (a
packet capture shows this and `max_fragment_length` 512), it checks the server
chain against a built-in root CA, it aborts if the server ignores the fragment
request, and its HTTP reader rejects records above 534 bytes.

| Change | Address | Applies |
| --- | --- | --- |
| Offer 13 signature schemes instead of Ed25519 | writer `0x0803bb02` | always |
| Accept a declined `max_fragment_length` | `0x0803d0f4` | always |
| Encrypted-record limit 800 → 8192 | `0x0803d70e`, `0x0803d78a` | always |
| Reader limit 534 → 4101, with a 4,352-byte staging buffer | `0x0804bb88`, call at `0x08024136` | always (the buffer serves plain HTTP too) |
| Do not install the root-CA verifier or factory client identity | call at `0x0804b71e` | owner HTTPS only |
| Accept a non-Ed25519 `CertificateVerify` scheme | `0x0803d4f8` | only without a verifier |
| Disable the server-triggered Wi-Fi firmware download/flash | call at `0x0802d658`, entry `0x0802cfc4` | always |

"Owner HTTPS only" means a consistent owner record selects https and DBLIB item 2
still equals its host. In every other case the stock chain check, signature check
and client identity are in place.

The last row is unrelated to owner HTTPS: it is a stock Wi-Fi mechanism, separate
from the Bluetooth OTA the bridge uses, by which the scale's own factory sync
session can be told by a server to download and flash a firmware image. It has
exactly one caller in stock v171 and no other reference (checked by scanning
every call and every literal pool for its address); this image removes that
caller and makes the function itself return immediately, so it is dead whichever
server the scale talks to. Bluetooth OTA is unaffected. As on WBS04/WBS05/WBS06.

**Owner HTTPS encrypts but does not authenticate the server**, as on the other
YOW models: no chain, host name or `CertificateVerify` signature is checked.
Someone who can redirect the scale's traffic can pose as the server.

### Limits

- Each TLS record, with its overhead, is limited to 8192 bytes. The limit was
  originally 4096, which is not enough for a real CA-issued chain: a live
  Traefik deployment's own Let's Encrypt chain (leaf + intermediate) puts the
  Certificate handshake message's content alone at 4,347 bytes, confirmed both
  by packet capture against the real server (hardware) and by replaying an
  equivalent-sized synthetic chain in the emulator. The backing receive buffer
  already grows by doubling, so this is a policy check, not a fixed-size
  allocation; raising it cannot overflow anything, only allow a larger
  allocation attempt. A server without fragment support must keep the
  certificate message and each reply record under 8192 bytes. Go servers send
  larger records as a connection goes on, so a reply much over that can fail
  with `Record too big !`. The sizes of real YOW server replies have not been
  measured against this limit.
- In emulation the client's heap allocations peaked at about 11 KB with a server
  that ignores the fragment request (8 KB with one that honours it), before
  this fix; a real CA chain pushes this higher since the buffer must hold the
  larger Certificate record. The free heap on the scale is unknown.

### What was tested

`test_tls.py` runs the patched firmware's own connect, TLS, send, receive and
HTTP parsing code in an emulator against servers on this computer:

- Go's `crypto/tls` (the TLS library in Traefik and Caddy) with ECDSA, RSA and
  Ed25519 self-signed certificates, and OpenSSL with an ECDSA one;
- a real CA-shaped chain (self-signed root → intermediate → leaf, all RSA, as
  Let's Encrypt issues), padded to the ~4.3 KB Certificate-message size
  measured against a live Traefik deployment, both accepted at the new 8192
  limit and, as a control, rejected the same way real hardware was at the old
  4096 one;
- replies up to 3,900 bytes, connection reuse, and data delivered a byte at a time;
- plain HTTP through the new receive path;
- rejection of the same server with no saved server, an http record or a stale
  record, and by stock firmware;
- the server-triggered Wi-Fi firmware download/flash is unreachable both at its
  one call site and, independently, at its own entry point;
- the startup Hello bitmap is replaced with the WBS06 smiley and its descriptor
  still points at it (and the scale's own display shows it; see
  [Hardware status](#hardware-status)).

Removing any one of the changed sites made at least one case fail. Sockets, DNS,
heap, random numbers and the settings database are stand-ins. A real CA-issued
chain and Traefik are now confirmed on hardware (see Hardware status below).
Not tested: Cloudflare, and a connection to Withings with these changes.

## Hardware status

- **Confirmed on hardware, with this exact image (SHA-256 `09522bfa…`, app CRC
  `b28163be`):** OTA, the scale rebooting into it, the `0x170` owner write and
  readback over BLE under the setup-window gate, a weigh-in synced to a YOW
  server over plain HTTP, and — after the 4096→8192 encrypted-record-limit
  fix above — a weigh-in synced over HTTPS to the same server (Traefik, a
  real Let's Encrypt chain).
- **Confirmed (packet capture, earlier build):** the Ed25519-only ClientHello;
  and, before the fix, a fatal `record_overflow` alert from the scale on the
  real server's Certificate record, which is what led to that fix.
- **Confirmed on hardware:** the startup screen shows the replaced smiley.
- Every build reports firmware **100**, so the version alone does not show which
  one is running; compare the application CRC-32. The bridge does not expose a
  way to read it back over BLE, so this only distinguishes builds you still
  have the files for.
- The bridge and web app preselect HTTPS for this model, as for the others,
  now that HTTPS sync is confirmed on hardware.

## Build and verify

From the repository root, with the stock package downloaded as above:

```sh
python3 -m venv local/.venv
local/.venv/bin/pip install -r firmware/wbs05s/v171/requirements.txt
local/.venv/bin/python firmware/wbs05s/v171/test_owner_target.py local/firmware/wbs05s/wbs05s_171_jm1oTs.bin
local/.venv/bin/python firmware/wbs05s/v171/test_tls.py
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
`test_tls.py` needs the `openssl` command, and `go` for the cases without
fragment support (they are skipped without it). Clang is needed only for the
maintainer build; end users apply the portable recipe with no compiler.

Addresses above are runtime addresses. For the application, container file
offset = runtime address − `0x08004000` + `0x68`.
