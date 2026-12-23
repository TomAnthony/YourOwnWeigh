# WS-50 / wbs02 v1721 → v1023

The patch replaces the stock 37×26 boot “Hello” bitmap with the approved YOW smiley, redirects the factory server host to a configurable owner hostname, forces HTTP in the native URL builder and adds the WPP 0x170 owner command, mirroring the WS-30 v102 design. It preserves the stock bootloader (record 12) and radio resources.

## Maintainer Build

Use Python 3.11+ and Apple Clang:

```sh
python3 firmware/ws50/v1721/build.py \
  --output local/firmware/ws50/wbs02_yow_1023.bin
```

Add `--offline-source PATH` for an identical stock image, or `--check-only` for in-memory validation. Both modes validate the generated image against the pinned output SHA-256 after structural checks; a compiler-dependent mismatch fails before any image or receipt is written. The builder downloads the pinned source and emits a private `.bin` and `.yow.json` receipt; it never connects to hardware.

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| Stock v1721 | 752,448 | `4aa0d7548c5e093c1740b28101686908f6005d038f4b11a213595704bb690d86` |
| YourOwnWeigh v1023 | 756,544 | `3ed6bcf5d282f84d022644a21d78f577650bd55e9f354607fcdcd5d3938dff4e` |

Stock URL: `http://cdnfw.withings.net/wbs02/wbs02_1721_qrH14m.bin` (SHA-1 `6f3af68e8a9b063322eb0ff45245fa2e8c5357bc`, matching the vendor firmware offer). Source and output must match their pinned hashes.

## Implementation And Limits

`build.py` is the entry point, `patch.py` handles compilation/container validation, and `owner_patch.c` implements WPP command 0x170 plus the URL host substitution. Three hook sites, located by static analysis of the pinned image:

- `0x1e746` — the WPP dispatcher call to `0x1efa4` is redirected to `owner_wpp_dispatch`. Other commands still call the original handler.
- `0x1eeec` — the setup DNS item-2 getter is redirected to `owner_target_read`, which reads the current user DBLIB bank.
- `0x26cd8` — the HTTP URL host copy is redirected to `owner_url_target_copy`, which reads the same DBLIB item.

The URL builder's HTTPS-format literal at `0x26d64` now points to the existing `http://%s/%s` format at `0x6fc02`. Native callers request TLS; changing the hostname alone did not change their transport. Both branches now construct HTTP URLs, without disabling TLS verification or altering endpoint paths.

Owner writes commit the hostname to current-bank **DBLIB item 2** using `0x2a509`, then read it back through the current-bank query API. The factory host RAM buffer is no longer used as owner storage. Reply callbacks call the stock reset helper at `0x1e121` and fragment sender at `0x55b47`; these are Thumb entry points, not interior instructions.

- Bluetooth Classic SPP; bootloader 12. WBS06 BLE does not apply.
- HTTP only, fixed port 80; hostname **1–59 ASCII bytes**.
- Native owner URLs use `/once`, `/session` and `/measure` when the saved host has no path prefix. The local server also accepts the `/cgi-bin/*` aliases. An owner packet capture confirmed 32-hex MD5 authentication with no `method` or `hashmethod` marker, using `<auth>:<secret>:<once>`. The server hashes `auth` exactly as sent; canonicalization is only for device lookup. The vendor-profile importer is separate and unchanged.
- The injected code (1,340 bytes) lives in a 4 KiB expansion appended after the app section; the pinned runtime version word stays at its original address.
- The boot bitmap at file offset `0x6dfdb` is the only stock artwork changed; the renderer pointer at `0x2b090` still points to `0x71f57`, and the same 37×26 format is used by WS-30.

The startup-face `.bin` is original artwork required by the maintainer builder and is included in the repository. New output directories are created with owner-only `0o700` permissions; these packaging fixes do not change the pinned v1023 image or require reflashing.

Every authenticated server session supplies `syp.utc`; after a power loss, complete an online sync or set the time through the bridge before relying on measurement timestamps. Stock RTC initialization/reset commands are present, but automatic cold-boot reset behavior has not been separately qualified.

Measurement groups retain unknown raw type IDs. Type 16 is the 50 kHz impedance magnitude in ohms (stock firmware `0x34fbc` → `0x5398a`). The scale computes body fat for its own display (routine `0x5060`, constants `0x52e8`–`0x5324`) and never uploads types 5, 6 or 8. The server derives them from weight and impedance and stores 6, 8 and 5 next to the uploaded types, each marked `derived: true`. It ports every branch of that routine: male and female, child (15 and under), the 15–17 blend, adult, athlete (`fm` 4) and `fm` 5 (+5 points), selected by the person's `fm & 0x7f` in the roster snapshot. Modes 0, 1, 2 and 6 make the scale compute no fat, so they give no derived values and no heart rate; a person without a roster entry gets none either. Only the adult-male standard branch is confirmed against the scale's display: 78.278 kg, 520 Ω, 180 cm, age 35.2, male computes 19.477 % and the scale displayed 19.5 (firmware 1023). A second WS-50 (firmware 1023, a person with `fm` 131) matched its display on two weigh-ins: 21.53 % → 21.5 and 21.08 % → 21.1. The other branches are transcribed from the firmware and not compared with hardware. Heart rate is measured only when fat was computed and screen 3 is in the user's `cs`. Weather responses deliberately contain no forecast, and a displayed weather/CO₂ screen alone does not establish freshness or an upload threshold. Air-quality reporting remains unqualified.

The server delivers the roster in the session reply; it is queued whenever a user is added, edited or retired. Imported people who are retired or unchecked for this scale in Users leave it at the next sync; people skipped at import stay on it. On the owner's scale (firmware 1023), a weigh-in uploaded heart rate (type 11) after the roster was delivered and not before. A person missing from a delivered roster disappears from the scale. After a roster whose `cs` omitted screens 10 (weather), 5 (umbrella) and 8 (steps) was delivered, the weather screen disappeared.

## Offline Qualification

From the repository root, in a Python environment with `unicorn` installed:

```sh
YOW_WBS02_STOCK=local/wbs02_1721_qrH14m.bin \
  python -m unittest discover -s tools -p test_ws50_owner_patch.py -v
python3 tools/package_firmware.py WBS02 \
  local/wbs02_1721_qrH14m.bin local/firmware/ws50/wbs02_yow_1023.bin
```

The maintainer regressions cover private output-directory creation, rejection of structurally valid compiler drift, the stock Wi-Fi read response, owner write/read replies, reload after fresh RAM initialization, matching DNS/HTTP host lookups, the complete native URL builder with both TLS and non-TLS inputs, the exact startup-bitmap replacement, storage/read errors and the hostname limit. The generated patch, stock URL formatter, dispatcher, DBLIB bank selection/swap and serial framing execute; physical DB transactions/reads, serial transmission, scheduler exclusion and debug logging are modelled. Compiler-free bridge generation matches the maintainer build byte for byte, with unchanged radio and bootloader resources.

