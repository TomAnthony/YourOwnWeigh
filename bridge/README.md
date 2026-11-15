# Python Bluetooth Bridge

The web app supplies the interface; this local component handles Bluetooth, firmware generation and updates. It connects outbound to the server over an authenticated WebSocket. Daily Wi-Fi syncing does not need the bridge running.

## Install And Run

Use Python 3.11+ on macOS, Linux or Windows (see [Windows Setup](#windows-setup)). On macOS, Bleak uses CoreBluetooth for WBS06 and WBS13; PyObjC uses IOBluetooth for WS-30. Bleak's minimum is macOS 10.15, subject to the installed Python and PyObjC wheels. On Monterey, use 12.3 or later because 12.0–12.2 has a discovery issue. Older systems are not tested here. See [Bleak platform support](https://bleak.readthedocs.io/en/latest/) and [macOS scanner notes](https://bleak.readthedocs.io/en/stable/backends/macos.html).

```sh
python3.11 -m venv .venv
.venv/bin/pip install ./bridge
.venv/bin/yow-bridge --log-file local/captures/bridge.log
```

Open Firmware Bridge in the web app, generate an invitation and paste it into Terminal. Grant Bluetooth access to the terminal application when macOS asks. Quit other scale setup apps. WS-30 may also require macOS Bluetooth pairing.

### Linux Setup

Use a native Linux system with BlueZ 5.55+ running, access to the system D-Bus, and a powered Bluetooth adapter. WBS06 and WBS13 use BLE; WS-30 requires Classic BR/EDR and RFCOMM as well. Install your distribution's BlueZ daemon and utilities (for example, `bluez` on Debian/Ubuntu or `bluez` and `bluez-utils` on Arch/Manjaro). `bluetoothctl --version`, `systemctl status bluetooth` and `rfkill list bluetooth` help check the installation. The bridge runs as your normal user, including over SSH when the distribution's D-Bus policy permits Bluetooth access. Do not run the bridge with sudo.

Both transports use BlueZ's public D-Bus API. Classic uses a temporary Serial Port client profile: BlueZ performs SDP and supplies the RFCOMM stream, so no `rfcomm bind`, fixed channel number, PyBluez or native compiler is needed. BLE pairs only the selected device and negotiates the ATT write size before sending model commands. The bridge does not replace the desktop's default pairing agent. If a device requests an interactive PIN/passkey, pair it through Linux Bluetooth settings first.

WBS06 has a dual-mode radio. BlueZ can otherwise choose Classic even after a BLE scan, so the bridge explicitly selects LE. On affected BlueZ versions, enable the experimental **D-Bus** APIs by setting `Experimental = true` under `[General]` in `/etc/bluetooth/main.conf`, then run `sudo systemctl restart bluetooth` and turn Bluetooth back on. This setup step needs admin rights; running the bridge does not. The bridge uses `PreferredBearer` when available, or `Adapter1.ConnectDevice` for a new unpaired scale on older BlueZ. It never deletes an existing bond automatically. If an earlier attempt paired WBS06 over Classic, remove that scale from Linux Bluetooth settings once and retry in setup mode.

An isolated Python installed using [uv](https://docs.astral.sh/uv/guides/install-python/) can be used if the system Python is older than 3.11; do not replace the distribution's system Python. With the bridge installed, use the same web invitation and command as on macOS. A hosted server needs no Node installation on this computer.

Linux discovery, connection, reconnect, identity probing and server/SSID readback have passed on both WBS06 v126 and WS-30 v102, using BlueZ 5.64, kernel 5.15, an Intel USB adapter and Python 3.12. Firmware generation also reproduced both pinned releases on Linux. Subsequent maintainer hardware tests confirmed successful Linux OTA updates and configuration reads and writes on both WBS06 and WS-30. Complete Setup and post-update Wi-Fi sync still need separate confirmation; see the [hardware checklist](../docs/hardware-acceptance.md) for coverage. Offline tests cover discovery races, cancellation, real D-Bus file-descriptor transfer, stream I/O, and disconnect cleanup.

### Windows Setup

Use Python 3.11+ on Windows 10/11 with a working Bluetooth adapter. The package installs the required Bluetooth dependencies. BLE uses Bleak's WinRT backend. WS-30 uses WinRT discovery and native Winsock RFCOMM. WS-50 is unsupported on Windows.

For WS-30, start setup with the underside button and pair it in Windows Bluetooth settings if prompted. In Firmware Bridge select **WS-30 (WBS03)** and scan. A paired device can appear while asleep, so keep the scale in setup mode for Connect and Probe. The transport resolves SPP by service GUID and requires no COM port or fixed RFCOMM channel. See the [hardware results](../docs/hardware-acceptance.md#connect-and-configure).

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\pip install .\bridge
.\.venv\Scripts\yow-bridge --log-file local\captures\bridge.log
```

Paste the invitation into the terminal as on macOS. Windows-specific behaviour:

- Discovery is limited to the WPP services. On WBS13, a full GATT enumeration fails inside WinRT (`E_UNEXPECTED`, or `ERROR_BAD_COMMAND` once bonded) on one of the scale's other services.
- The WPP characteristic needs encryption. The bridge pairs ("Just Works") the first time notifications are refused. After a factory reset the scale advertises a new address and the old bond is stale; remove it in **Settings → Bluetooth & devices** if pairing fails.
- WinRT reports the default ATT MTU for about 1.5 s after connecting; the bridge waits for the negotiated value (185 was observed) so OTA uses full-size writes.
- If the WPP service is missing from Windows' GATT cache (for example after an OTA), the bridge rediscovers once without the cache. A scale that has left setup mode answers that with `ERROR_BAD_COMMAND`, reported as "The scale did not answer".
- Ctrl-C is handled through the event loop, and is still refused while an OTA transfer is in progress.

Windows 11 with Python 3.11 and Bleak 2.1 has passed the full WBS13 workflow on hardware: discovery, probe, OTA from stock v1311 to YOW v103 (about six minutes), import, owner server and Wi-Fi configuration, Complete Setup, and HTTPS sync of recognised weight, body composition and heart rate.

Keep the computer's clock synchronised: connection invitations expire, and the bridge timestamps firmware observations. On systemd-based distributions, `timedatectl status` reports clock synchronisation.

Invitations last ten minutes; an established pairing lasts seven days or until revoked. Use `--resume` to reconnect. Pairing state, firmware cache and the operation journal live under `~/.local/share/yow`; `--state-dir PATH` overrides this. Remote server URLs require verified HTTPS; loopback HTTP is allowed.

After updating the checkout, reinstall with `.venv/bin/pip install --upgrade ./bridge` and restart the bridge when no OTA is running. The Python module can also be launched as `python -m yow_bridge`.

## Discovery And Identification

Classic results distinguish **Paired · Not Seen This Scan**, **Seen This Scan**, and **Connected To Computer**. A saved pairing does not establish presence; discovery does not establish setup mode. Connect is available as soon as a device is seen or connected to the computer. It stops discovery and automatically probes the scale. Cached paired devices remain available after scanning finishes.

The WS-30 probe allows its serial reset to settle and retries the read-only identity request once after a short first timeout. OTA and configuration writes are not retried this way.

**WBS06 stock v551 requires Scan Classic for its firmware update.** If a BLE
probe finds v551, the bridge warns and disables OTA before sending any update
command. Disconnect, put the scale back into Start App, choose **Scan Classic**,
and connect to its Body entry. The identity probe confirms WBS06 and enables
its 512-byte/four-packet Classic OTA path. After updating, reconnect with
**Scan BLE** for normal YOW setup. Classic for WBS06 requires macOS or Linux. Windows supports
Classic only for WS-30.

Stock v551 repeatedly loses BLE after about 40 seconds on the tested Mac.
Direct Classic OTA to YOW v127 passed on that Mac/scale; Linux's WBS06 Classic
hardware path remains untested. The bridge implementation uses the exchange
qualified by that diagnostic harness. See the [v551 investigation](../docs/wbs06-v551.md).

An unrecognised model that speaks the same WPP identity protocol can supply credentials for the web app's read-only Withings firmware-offer lookup. Device-changing commands stay disabled. On macOS, enter the scale's pairing code when prompted; Bluetooth bonding does not register the scale with Withings or complete setup. Other Bluetooth services or probe formats need their own adapter.

Body Smart/WBS13 supports stock v1311 / bootloader 2 and YOW v100–v103, generating the pinned v103 image. Its factory identity omits the secret; YOW firmware supplies it for device import. On v100–v103, the owner hostname, Wi-Fi settings, clock and explicit Complete Setup commands are available. Live OTA, reconnect/probe, setup, local-user roster adoption, HTTP capture and HTTPS sync to the YOW Cloudflare Worker passed on 31 October 2026, including weight, body composition, heart rate and recovery of queued readings. Use local server users for its roster: Withings import requires a separate client-certificate lookup.

WBS13 v103 adds a native-resolution YOW startup smiley with outward-tilted eyes based on the teal app icon. The v100 live results above remain the protocol baseline; v103 passed offline rendering and firmware checks, and the maintainer confirmed the smiley works on the physical scale on 31 October 2026.

WBS13 is a supported model and uses the shared Bleak transport on macOS and Linux. Its Bluetooth workflow has been exercised on macOS; a Linux WBS13 hardware check remains outstanding. This is transport validation: the firmware image and server protocol are the same on either platform, and daily Wi-Fi sync does not use the computer. Factory-reset previously Withings-registered scales before setup. Remaining coverage checks are recorded in the [hardware checklist](../docs/hardware-acceptance.md) and [WBS13 firmware notes](../firmware/wbs13/v1311/README.md).

WS-50/WBS02 uses Classic on macOS and Linux, with stock v1721 / bootloader 12 and YOW v1023. Its owner hostname, Wi-Fi settings, clock, Complete Setup and OTA share the WS-30 workflow; v1023 replaces the stock 37×26 Hello bitmap with the same approved smiley and forces HTTP. The owner server uses native `/once`, `/session` and `/measure` paths and MD5 authentication; the web app also accepts the `/cgi-bin/*` aliases on the scale-only listener. Vendor-profile imports remain on the shared SHA-256 compatibility exchange.

Body+/WBS05 is available for testing its first YOW v100 OTA candidate, starting
from stock v1651 / bootloader 6. The bridge verifies the Body+ identity and its
own BLE service before enabling OTA. Generate Firmware downloads the pinned
stock image and reproduces v100 without a compiler. The candidate uses the
normal `FLASH` confirmation and remains labeled as awaiting a hardware test.
On v100, hostname/HTTP/HTTPS, Wi-Fi, time and Complete Setup are available.
Bridge 0.4.9 enables device import on stock v1651 and YOW v100. Accept the import
prompt, then choose household users in **Scales → Edit Settings**. WBS05 uses
local users rather than Withings account import; no UART certificate extraction
is needed. Hardware OTA, hostname/protocol and Wi-Fi setup have been confirmed;
the first complete roster/weigh-in sync remains to be checked. See the
[WBS05 notes](../firmware/wbs05/v1651/README.md).

## Progress And Recovery

Commands serialize per bridge and bind to a device ID and connection generation. Duplicate command IDs return their retained result; a changed request under the same ID fails. Firmware stays in local memory/cache. Manual upload relays bounded chunks through the server without saving firmware in its database.

An active OTA continues across browser or server disconnection. Ctrl-C is deferred during the transfer. Terminal progress appears about every five seconds and at stage changes; the browser restores progress after reconnect. Force-killing the process, losing Bluetooth or removing power can leave an incomplete slot. The journal is **not** a resumable flash protocol: reconnect and check the running version before another update. `--resume` restores server pairing, not a partially written image.

The bridge reconnects automatically. HTTP 401 means the pairing expired or was revoked; 409 means another connection is still registered and is retried. Heartbeats run every ten seconds, and the server marks a silent helper disconnected after 45 seconds plus scheduling delay. A reconnect from the same process replaces its own socket; a separate process waits for the stale connection to expire.

WebSocket protocol rejection (1002/1003) stops reconnection: update the server and bridge to matching releases, then restart with `--resume`. An active firmware transfer finishes locally before the bridge exits. Other repeated connection failures use increasing delays up to 30 seconds, including sockets that close immediately after connecting.

Logs contain stages, counts and errors, not raw protocol payloads or credentials. Device-secret reveal/export is sent only to the requesting browser. Logs remain local.

## Development

`--simulate` uses synthetic devices without accessing Bluetooth. It exercises the WebSocket, UI, exports and firmware-generation code; simulated OTA does not write hardware. Every registered model has a simulation profile; WBS02 starts on stock v1721 and its generated v1023 update remains installed across simulated reconnects. Use a disposable server database.

- `models/protocol.py`: WPP/TLV and Classic framing.
- `models/session.py`: identity, provisioning and OTA acknowledgments.
- `transports/ble.py`, `transports/classic_macos.py`: platform radio access.
- `transports/classic_linux.py`, `transports/bluez.py`: BlueZ discovery, RFCOMM streams and BLE pairing/MTU handling.
- `application.py`: command lifecycle, connection guards, artifacts and progress.
- `__main__.py`: CLI, pairing and WebSocket lifecycle.
- `firmware/`: pinned source download, container validation and patch recipes.

Run `python -m unittest discover -s bridge/tests -v` after installing the package. Set `YOW_TEST_FIRMWARE_DIR=local/firmware` for exact private-image tests. See the [wire contract](../contracts/bridge/v1/README.md) and [hardware checklist](../docs/hardware-acceptance.md) before adding a model or platform.

For a read-only radio check without a web server, run:

```sh
.venv/bin/python -m yow_bridge.diagnose --model WBS06 --probe --read-configuration
.venv/bin/python -m yow_bridge.diagnose --model WBS03 --probe --read-configuration
```

Omit `--probe` for discovery only. If several scales are present, add `--device DEVICE_ID` using the identifier printed by discovery. The check prints public identity and optional hostname/SSID readback; it does not reveal the secret, flash firmware, change Wi-Fi settings or complete setup.

## Firmware

The recipes produce WBS06 v127 from stock 1181, WS-30 v102 from stock 921 and WBS13 v103 from stock 1311. They verify source/output SHA-256, section CRCs, version words and preserved radio/bootloader resources. Only original changes and source-copy instructions are distributed; no vendor image is bundled.

Maintainers use the source builders in `firmware/` and `tools/package_firmware.py`. End users need no compiler. The manual picker accepts a completed `.bin`. A known stock or YOW image requires `FLASH`; an unknown image shows a warning and requires `FLASH UNKNOWN`. Unknown images still have to pass container CRCs, model bounds and unchanged bootloader/radio checks, and known-defective images remain blocked. The bridge rechecks the bytes and confirmation immediately before transfer. Structural checks cannot establish that arbitrary custom application code is safe.
