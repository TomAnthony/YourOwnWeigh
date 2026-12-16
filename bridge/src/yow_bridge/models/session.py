"""Application commands for registered BLE and Classic (RFCOMM) scale models.

Transport objects provide write(bytes), disconnect(), max_write, and deliver raw
bytes through receive(). No Wi-Fi password or device secret is logged here.
OTA bytes are never retried: after START an uncertain result needs a new probe.
"""

import asyncio
import hashlib
import ipaddress
import logging
import re
import secrets
import struct
from datetime import UTC, datetime

from .registry import MODELS, classic_model_for, spec
from .protocol import (
    Decoder,
    ProtocolError,
    SerialDecoder,
    decode_probe,
    encode,
    serial_packet,
    tlv,
)

LOG = logging.getLogger("yow")
CLASSIC_RESET_WAIT = 1.0
CLASSIC_PROBE_FIRST_TIMEOUT = 5.0
WBS06_551_CLASSIC_REQUIRED = (
    "WBS06 v551 requires Classic Bluetooth for firmware updates. "
    "Disconnect, put the scale back in Start App, then use Scan Classic. "
    "Classic requires a Mac or Linux computer."
)


def timestamp():
    return datetime.now(UTC).isoformat()


def hostname(value, limit):
    if not isinstance(value, str) or not value or len(value.encode("ascii")) > limit:
        raise ValueError(f"Hostname must be 1–{limit} ASCII bytes")
    value = value.lower()
    if re.fullmatch(r"\d+(?:\.\d+){3}", value):
        ipaddress.IPv4Address(value)
    elif any(
        not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part)
        for part in value.split(".")
    ):
        raise ValueError(
            "Use a hostname or IPv4 address without a scheme, port, or path"
        )
    if (
        value == "withings.net"
        or value.endswith(".withings.net")
        or value == "withings.com"
        or value.endswith(".withings.com")
    ):
        raise ValueError("Use your own server hostname")
    return value


class ScaleSession:
    def __init__(self, model, transport):
        if model not in MODELS:
            raise ValueError("Unsupported model")
        self.model, self.transport = model, transport
        self.spec = spec(model)
        # Keep the wire framing selected by discovery even if the identity
        # normalizes a Classic candidate to the dual-mode WBS06 model.
        self.transport_kind = self.spec.transport
        self.serial_reset = asyncio.Event()
        self.decoder = SerialDecoder(self.serial_reset.set) if self.transport_kind == "classic" else Decoder()
        self.inbox = asyncio.Queue()
        self.identity = None
        self.mtu = self.spec.mtu
        self.ota_started = False

    def receive(self, data):
        try:
            for frame in self.decoder.feed(data):
                self.inbox.put_nowait(frame)
        except Exception as error:
            self.inbox.put_nowait(error)

    def disconnected(self):
        self.inbox.put_nowait(ConnectionError("Scale disconnected"))

    async def send(self, data):
        packet = serial_packet(data) if self.transport_kind == "classic" else data
        if len(packet) > self.transport.max_write:
            raise ProtocolError("Command exceeds the Bluetooth write limit")
        await self.transport.write(packet)

    async def wait(self, command, timeout=20):
        async with asyncio.timeout(timeout):
            while True:
                item = await self.inbox.get()
                if isinstance(item, Exception):
                    raise item
                if item.command == 0x100:
                    value = item.value(0x110)
                    if len(value) != 6:
                        raise ProtocolError("Invalid WPP error")
                    rejected, code = struct.unpack(">Hi", value)
                    raise ProtocolError(f"Scale rejected command {rejected:#x}: {code}")
                if item.command == command:
                    return item
                # OTA progress arriving where a different response is expected
                # is an ordering error, not a frame that can safely be ignored.
                if item.command in (0x401, 0x402, 0x403):
                    raise ProtocolError("Unexpected OTA response order")

    async def request(self, command, payload=b"", timeout=20):
        packet = encode(command, payload)
        # The proven BLE path sends each control frame in one ATT write. Do
        # not assume the scale reassembles arbitrarily split control frames.
        if self.transport_kind != "classic" and len(packet) > self.mtu:
            raise ProtocolError("Control frame exceeds the scale's negotiated MTU")
        await self.send(packet)
        return await self.wait(command, timeout)

    async def probe(self):
        # A failed or changed identity/MTU response must never retain a prior
        # successful probe's write capabilities on the same connection.
        self.identity = None
        self.mtu = self.spec.mtu
        payload = tlv(0x12A, b"\x01\x01\x00\x00\x00\x01")
        if self.transport_kind == "classic":
            self.serial_reset.clear()
            await self.transport.write(b"\x01\x00")
            try:
                await asyncio.wait_for(self.serial_reset.wait(), CLASSIC_RESET_WAIT)
            except TimeoutError:
                # Some firmware does not echo the reset. Give its serial state
                # machine time to settle instead of requiring a reply to exist.
                pass
            await asyncio.sleep(0.25)
            try:
                reply = await self.request(0x101, payload, CLASSIC_PROBE_FIRST_TIMEOUT)
            except TimeoutError:
                LOG.info("Classic first identity probe timed out; retrying the read-only probe once")
                # The first reset/probe can race startup on WS-30 (also seen in
                # the native app). Repeat ONLY this read-only identity request,
                # on the existing stream, not reset/OTA/provisioning commands.
                reply = await self.request(0x101, payload)
        else:
            reply = await self.request(0x101, payload)
        identity = decode_probe(reply)
        name, boot = identity["name"], identity["bootloaderVersion"]
        mac = re.sub(r"[:-]", "", identity["mac"]).upper()
        if not re.fullmatch(r"[0-9A-F]{12}", mac):
            raise ProtocolError("Probe contains an invalid device identity")
        # UUIDs distinguish the modern WPP transport, but are not a model ID.
        # Enable the WBS13 path only for the exact observed probe
        # identity and service profile, never another device on the same UUIDs.
        modern = getattr(self.transport, "wpp_profile", None) == "WBS13"
        cardio = getattr(self.transport, "wpp_profile", None) == "WBS04"
        body_plus = getattr(self.transport, "wpp_profile", None) == "WBS05"
        body_plus_s = getattr(self.transport, "wpp_profile", None) == "WBS05S"
        if self.transport_kind != "classic" and modern:
            self.model, self.spec = "WBS13", MODELS["WBS13"]
        if self.transport_kind != "classic" and cardio and name == "Body Cardio" and boot == 12 and identity["hardwareVersion"] == 0xFFFFFF:
            self.model, self.spec = "WBS04", MODELS["WBS04"]
        if self.transport_kind != "classic" and body_plus and name == "Body+" and boot == 6 and identity["hardwareVersion"] == 0xFFFFFF:
            self.model, self.spec = "WBS05", MODELS["WBS05"]
        # Later Body+ revision, promoted only for its exact probe identity and
        # service profile (like WBS05/WBS04 above). Its reviewed image lets it
        # join the identity-only allowlist below, so a probed scale is supported.
        if self.transport_kind != "classic" and body_plus_s and name == "Body+" and boot == 8 and identity["hardwareVersion"] == 0xFFFFFF:
            self.model, self.spec = "WBS05S", MODELS["WBS05S"]
        classic = self.transport_kind == "classic"
        if classic:
            # Normalize the candidate model from the observed probe identity.
            matched = classic_model_for(boot, name)
            if matched:
                self.model, self.spec = matched, MODELS[matched]
            self.mtu = 512 if self.spec.classic_ota else self.spec.mtu
        s = self.spec
        supported = bool(
            s.name.search(name)
            and boot == s.bootloader
            and (s.hardware is None or identity["hardwareVersion"] == s.hardware)
            and (not s.require_modern or modern)
            and (self.model != "WBS04" or cardio)
            and (self.model != "WBS05" or body_plus or (classic and s.classic_ota))
            and (self.model != "WBS05S" or body_plus_s)
        )
        supported = supported and (self.model in ("WBS13", "WBS04", "WBS05", "WBS05S") or not getattr(self.transport, "identity_only", False))
        # A factory-new Body Smart returned a valid identity with an empty
        # secret. Show that identity without enabling provisioning or claiming
        # credentials are available. Supported models still require their key;
        # a nonempty malformed key is an error on every model.
        secret = identity["secret"]
        if not re.fullmatch(r"[0-9a-fA-F]{16}", secret) and ((supported and self.model != "WBS13") or secret):
            raise ProtocolError("Probe contains an invalid device identity")
        # v551 predates command 0x155 (unknown command, -3). Finish its BLE
        # identity probe so we can direct the user to Classic. Do not turn an
        # arbitrary failed MTU exchange into a legacy-firmware assumption.
        legacy_ble = self.model == "WBS06" and identity["firmwareVersion"] == 551
        if not classic and supported and not legacy_ble:
            reply = await self.request(0x155, tlv(0x990, struct.pack(">H", 512)))
            if self.model == "WBS13":
                # Original v1311 handler: 0x990 maximum packet, 0x992 ATT MTU
                # minus three. Require both reviewed fields for initial OTA.
                fields = [reply.value(tag) for tag in (0x990, 0x992)]
                if any(len(value) != 2 for value in fields):
                    raise ProtocolError("Invalid WBS13 MTU response")
                hints = [struct.unpack(">H", value)[0] for value in fields]
                if any(not 20 <= value <= 512 for value in hints):
                    raise ProtocolError("Invalid WBS13 MTU limits")
                self.mtu = min(*hints, self.transport.max_write)
            else:
                hints = [
                    struct.unpack_from(">H", value, i)[0]
                    for _, value in reply.tlvs()
                    for i in range(0, len(value) - 1, 2)
                ]
                self.mtu = min([n for n in hints if 20 <= n <= 512] or [20])
        identity.update(model=self.model, mac=mac, observedAt=timestamp(), supported=supported)
        self.identity = identity
        self.ota_started = False
        if warning := self.connection_warning():
            LOG.warning(warning)
        return self.public_identity()

    def connection_warning(self):
        if not self.identity or not self.identity.get("supported") or self.model != "WBS06":
            return None
        if self.identity["firmwareVersion"] == 551 and self.transport_kind != "classic":
            return WBS06_551_CLASSIC_REQUIRED
        if self.identity["firmwareVersion"] != 551 and self.transport_kind == "classic":
            return "Use Scan BLE to reconnect to this WBS06. Classic is enabled only for the stock v551 firmware update."
        return None

    def require_identity(self):
        if self.identity is None:
            raise ProtocolError("Probe & Complete Connection first")

    def require_probe(self):
        self.require_identity()
        if self.identity.get("supported") is False:
            raise ProtocolError("This scale is unrecognised; only the read-only firmware lookup is available")

    def capabilities(self):
        self.require_identity()
        if self.identity.get("supported") is False:
            return dict(
                ota=False, serverRead=False, serverWrite=False,
                serverTransports=[], hostnameMaxBytes=0, wifiWrite=False,
                wifiRead=False, wifiConnectionResult=False,
                completeSetup=False, firmwareRead=False, otaDestinationRead=False,
            )
        version = self.identity["firmwareVersion"]
        if self.model == "WBS06" and (version == 551 or self.transport_kind == "classic"):
            # Stock v551 BLE fails after ~40 seconds on the tested Mac. The
            # direct Classic OTA passed on hardware (512 bytes, window 4).
            # Other WBS06 versions use their established BLE provisioning path.
            return dict(
                ota=version == 551 and self.transport_kind == "classic", serverRead=False, serverWrite=False,
                serverTransports=[], hostnameMaxBytes=0,
                wifiWrite=False, wifiRead=False, wifiConnectionResult=False,
                completeSetup=False, setTime=False, enrollment=False,
                firmwareRead=False, otaDestinationRead=False,
            )
        if self.model in ("WBS05", "WBS05S"):
            # The normal probe supplies the secret on stock and YOW firmware.
            # YOW uses local users; vendor import needs a client certificate.
            # WBS05S (later Body+) has the same capabilities: its v100 adds the
            # same 0x170 owner command, with writes gated on the setup window.
            owner = version in self.spec.owner_firmware
            known = version in self.spec.known_firmware
            return dict(
                ota=known, serverRead=owner, serverWrite=owner,
                serverTransports=["http", "https"] if owner else [],
                hostnameMaxBytes=self.spec.hostname_limit,
                wifiWrite=known, wifiRead="ssid-only" if known else False,
                wifiConnectionResult="device-reported" if known else False,
                completeSetup=known, setTime=known,
                enrollment=known and bool(self.identity["secret"]),
                vendorFirmwareOfferRead=False,
                firmwareRead=False, otaDestinationRead=False,
            )
        if self.model == "WBS13":
            owner = version in self.spec.owner_firmware
            return dict(
                ota=version in self.spec.known_firmware,
                serverRead=owner, serverWrite=owner,
                serverTransports=["http", "https"] if owner else [],
                hostnameMaxBytes=self.spec.hostname_limit if owner else 0,
                wifiWrite=owner, wifiRead="ssid-only" if owner else False,
                wifiConnectionResult="device-reported" if owner else False,
                completeSetup=owner, setTime=owner,
                enrollment=owner and bool(self.identity["secret"]),
                vendorFirmwareOfferRead=False,
                firmwareRead=False, otaDestinationRead=False,
            )
        if self.model == "WBS04":
            # Body Cardio mirrors WBS06: Withings import + Wi-Fi/setup commands
            # work on stock firmware; only server-target config needs YOW firmware.
            owner = version in (100, 101, 102)
            return dict(
                ota=version in (2231, 100, 101, 102),
                serverRead=owner,
                serverWrite=owner,
                # v100 is the HTTP-only image whose owner handler rejects https;
                # from v101 the firmware carries the ported WBS06 TLS stages and
                # accepts both. (HTTPS verified on a real Body Cardio.)
                serverTransports=(["http", "https"] if version >= 101 else ["http"]) if owner else [],
                hostnameMaxBytes=48,
                wifiWrite=True,
                wifiRead="ssid-only",
                wifiConnectionResult="device-reported",
                completeSetup=True,
                enrollment=version in self.spec.known_firmware and bool(self.identity["secret"]),
                firmwareRead=False,
                otaDestinationRead=False,
            )
        body = self.model == "WBS06"
        owner = version in self.spec.owner_firmware
        known = version in self.spec.known_firmware
        return dict(
            ota=known,
            serverRead=owner,
            serverWrite=owner,
            serverTransports=["http", "https"] if body and version >= 124 else ["http"],
            hostnameMaxBytes=self.spec.hostname_limit if owner else (59 if not body else 48),
            wifiWrite=True,
            wifiRead="ssid-only",
            wifiConnectionResult="device-reported",
            secondaryWifi=self.model == "WBS03" and version == 1103,
            completeSetup=True,
            enrollment=known and bool(self.identity["secret"]),
            firmwareRead=False,
            otaDestinationRead=False,
        )

    def public_identity(self):
        self.require_identity()
        return {
            **{key: value for key, value in self.identity.items() if key != "secret"},
            "transport": self.transport_kind,
            "connectionWarning": self.connection_warning(),
            "secretAvailable": bool(self.identity["secret"]),
            "capabilities": self.capabilities(),
        }

    def export(self, label):
        self.require_probe()
        if not self.capabilities().get("enrollment"):
            firmware = "supported YOW firmware" if self.model == "WBS13" else "supported firmware"
            raise ProtocolError(f"{self.model} import requires {firmware} and a device secret")
        i = self.identity
        return dict(
            format=self.spec.export_format,
            model=self.model,
            name=i["name"],
            mac=i["mac"],
            session_secret=i["secret"],
            firmware_version=i["firmwareVersion"],
            bootloader_version=i["bootloaderVersion"],
            hardware_version=i["hardwareVersion"],
            rescue_version=i["rescueVersion"],
            probe_identifier=i["identifier"],
            captured_at=int(datetime.fromisoformat(i["observedAt"].replace("Z", "+00:00")).timestamp()),
        )

    async def complete_setup(self):
        self.require_probe()
        if not self.capabilities()["completeSetup"]:
            raise ProtocolError("Setup completion is not enabled for this firmware")
        await self.request(0x113)
        return dict(acknowledged=True, expectedDisconnect=True)

    async def owner(self, value):
        reply = await self.request(0x170, tlv(0x170, value))
        return reply.value(0x170)

    async def read_server(self):
        if not self.capabilities()["serverRead"]:
            return dict(supported=False)
        if self.spec.transport == "classic":
            data = await self.owner(bytes([1, 0, 0]))
            if len(data) < 4 or data[:2] != b"\x01\x00" or len(data) != 4 + data[3]:
                raise ProtocolError("Invalid owner target response")
            if data[2] == 2:
                return dict(supported=True, unset=True)
            if data[2] != 0:
                raise ProtocolError(f"Owner target rejected: {data[2]}")
            return dict(
                host=data[4:].decode("ascii"),
                transport="http",
                supported=True,
                unset=False,
            )
        host = bytearray()
        expected = None
        while True:
            data = await self.owner(bytes([1, 5, len(host)]))
            if len(data) < 5 or data[:2] != b"\x01\x05":
                raise ProtocolError("Invalid owner target chunk")
            if data[2] == 2 and not host:
                return dict(supported=True, unset=True)
            if (
                data[2] != 0
                or data[3] not in (0, 1)
                or not 1 <= data[4] <= 63
                or not 1 <= len(data) - 5 <= 6
            ):
                raise ProtocolError("Invalid owner target chunk")
            header = (data[3], data[4])
            if expected is not None and header != expected:
                raise ProtocolError("Owner target changed while reading")
            expected = header
            host.extend(data[5:])
            if len(host) > data[4]:
                raise ProtocolError("Owner target response exceeds declared length")
            if len(host) == data[4]:
                return dict(
                    host=host.decode("ascii"),
                    transport="https" if data[3] else "http",
                    supported=True,
                    unset=False,
                )

    async def set_server(self, host, transport):
        caps = self.capabilities()
        if not caps["serverWrite"]:
            raise ProtocolError("Install owner firmware before changing the server")
        host = hostname(host, caps["hostnameMaxBytes"])
        if transport not in caps["serverTransports"]:
            raise ValueError("This firmware does not support the requested transport")
        raw = host.encode("ascii")
        if self.spec.transport == "classic":
            reply = await self.owner(bytes([1, 1, len(raw)]) + raw)
            if reply != bytes([1, 1, 0, len(raw)]) + raw:
                raise ProtocolError("Owner target write rejected")
        else:
            ident, mode = secrets.randbelow(255) + 1, int(transport == "https")
            commands = [bytes([1, 2, ident, mode, len(raw)])]
            commands += [
                bytes([1, 3, ident, offset, len(raw[offset : offset + 6])])
                + raw[offset : offset + 6]
                for offset in range(0, len(raw), 6)
            ]
            commands += [bytes([1, 4, ident])]
            for command in commands:
                reply = await self.owner(command)
                if reply != bytes([1, command[1], 0, mode, 0]):
                    raise ProtocolError("Owner target write rejected")
        readback = await self.read_server()
        if readback.get("host") != host or readback.get("transport") != transport:
            raise ProtocolError("Stored owner target does not match")
        return dict(
            host=host, transport=transport, readbackMatches=True, observedAt=timestamp()
        )

    async def read_wifi(self):
        self.require_probe()
        if not self.capabilities()["wifiRead"]:
            return dict(supported=False)
        record = await self._read_wifi_record()
        if record is None:
            return dict(ssid="", unset=True, supported=True, observedAt=timestamp())
        # WS-30 may include a password; expose only its SSID.
        return dict(ssid=self._wifi_ssid(record), supported=True, observedAt=timestamp())

    @staticmethod
    def _wifi_ssid(record):
        return record[1:1 + record[0]].decode("utf-8")

    async def _read_wifi_record(self):
        """Read the validated wire record for private comparison only."""
        reply = await self.request(0x104)
        # A scale with no stored Wi-Fi answers without any payload. Seen on
        # WBS13 v1311, WBS02 v1721, WBS06 v127 (synced again once Wi-Fi was
        # rewritten) and WBS05; the other models handle the read the same way.
        if not reply.payload:
            return None
        data = reply.value(0x104)
        if not data or len(data) < data[0] + 2:
            raise ProtocolError("Invalid stored Wi-Fi response")
        end = data[0] + 1
        password_length = data[end]
        if len(data) != end + 1 + password_length or password_length > 64:
            raise ProtocolError("Invalid stored Wi-Fi response")
        return data

    async def read_secondary_wifi(self):
        self.require_probe()
        if not self.capabilities().get("secondaryWifi"):
            return dict(supported=False)
        data = await self.owner(bytes([1, 0x10, 0]))
        if data == b"\x01\x10\x02\x00":
            return dict(supported=True, unset=True, ssid="", observedAt=timestamp())
        if (len(data) < 5 or data[:3] != b"\x01\x10\x00"
                or not 1 <= data[3] <= 32 or len(data) != data[3]+4
                or any(c < 32 or c > 126 for c in data[4:])):
            raise ProtocolError("Invalid secondary Wi-Fi response")
        return dict(supported=True, unset=False, ssid=data[4:].decode("ascii"),
                    security="WPA2-AES", observedAt=timestamp())

    async def set_secondary_wifi(self, ssid, password):
        self.require_probe()
        if not self.capabilities().get("secondaryWifi"):
            raise ProtocolError("Secondary Wi-Fi requires WS-30 experimental firmware 1103")
        if (not isinstance(ssid, str) or not isinstance(password, str)
                or not 1 <= len(ssid) <= 32 or not 8 <= len(password) <= 63
                or any(ord(c) < 32 or ord(c) > 126 for c in ssid+password)):
            raise ValueError("Use a 1–32 byte printable ASCII SSID and 8–63 byte WPA2-AES password")
        primary = await self._read_wifi_record()
        if primary is None or not primary[0]:
            raise ValueError("Configure the primary Wi-Fi network first.")
        primary_ssid = self._wifi_ssid(primary)
        if primary_ssid == ssid:
            raise ValueError("Choose a secondary network different from the primary")
        raw = ssid.encode("ascii")
        # Store the network-specific derived key, not a second copy of the
        # passphrase. It is still a credential; never put it in logs/results.
        key = hashlib.pbkdf2_hmac("sha1", password.encode("ascii"), raw, 4096, 32).hex().encode("ascii")
        data = await self.owner(bytes([1, 0x11, len(raw)]) + raw + key)
        if data != bytes([1, 0x11, 0, len(raw)]) + raw:
            raise ProtocolError("Secondary Wi-Fi write rejected or not verified")
        readback = await self.read_secondary_wifi()
        if readback.get("ssid") != ssid or await self._read_wifi_record() != primary:
            raise ProtocolError("Wi-Fi profile readback does not match")
        return dict(ssid=ssid, primarySsid=primary_ssid, readbackMatches=True,
                    primaryPreserved=True, joinStatus="not-tested", observedAt=timestamp())

    async def clear_secondary_wifi(self):
        self.require_probe()
        if not self.capabilities().get("secondaryWifi"):
            raise ProtocolError("Secondary Wi-Fi requires WS-30 experimental firmware 1103")
        data = await self.owner(bytes([1, 0x11, 0]))
        if data != b"\x01\x11\x00\x00" or not (await self.read_secondary_wifi()).get("unset"):
            raise ProtocolError("Secondary Wi-Fi removal not verified")
        return dict(unset=True, readbackMatches=True, observedAt=timestamp())

    async def connect_wifi(self, ssid, password):
        self.require_probe()
        if not self.capabilities()["wifiWrite"]:
            raise ProtocolError("Wi-Fi configuration is not enabled for this firmware")
        ssid_bytes, password_bytes = ssid.encode("utf-8"), password.encode("utf-8")
        if (
            not ssid.isascii()
            or not password.isascii()
            or not 1 <= len(ssid_bytes) <= 32
            or not 8 <= len(password_bytes) <= 63
        ):
            raise ValueError(
                "Use a 1–32 byte ASCII SSID and 8–63 byte ASCII WPA2 password"
            )
        reply = await self.request(
            0x103,
            tlv(
                0x104,
                bytes([len(ssid_bytes)])
                + ssid_bytes
                + bytes([len(password_bytes)])
                + password_bytes,
            )
            + tlv(0x113),
            timeout=90,
        )
        result = reply.value(0x106)
        if len(result) < 2:
            raise ProtocolError("Missing Wi-Fi connection result")
        joined = result[:2] == b"\x00\x00"
        stored = await self.read_wifi()
        return dict(
            ssid=stored["ssid"],
            storedSsidMatches=stored["ssid"] == ssid,
            joinStatus="success" if joined else "failed",
            observedAt=timestamp(),
        )

    async def set_time(self, utcSeconds, goff, dst, ngoff):
        self.require_probe()
        if self.capabilities().get("setTime") is False:
            raise ProtocolError("Time configuration is not enabled for this firmware")
        if (
            any(type(x) is not int for x in (utcSeconds, goff, dst, ngoff))
            or not 0 <= utcSeconds <= 0xFFFFFFFF
            or not 0 <= dst <= 0xFFFFFFFF
            or any(abs(x) > 86400 for x in (goff, ngoff))
        ):
            raise ValueError("Invalid clock fields")
        await self.request(
            0x501, tlv(0x501, struct.pack(">IiIi", utcSeconds, goff, dst, ngoff))
        )
        return dict(acknowledged=True)

    async def install(self, image, progress):
        """Transfer a previously inspected full image; no erase/slot selection API."""
        self.require_probe()
        if not self.capabilities()["ota"]:
            raise ProtocolError(self.connection_warning() or "Unqualified source firmware; OTA is unavailable")
        classic = self.transport_kind == "classic"
        if self.spec.classic_ota and classic and self.transport.max_write < 512 + 4:
            # Dual-mode Classic OTA requires 512-byte payloads plus four serial framing bytes.
            # Reject a known-incompatible transport before START can erase a slot.
            raise ProtocolError("Classic OTA packet exceeds the RFCOMM MTU")
        self.ota_started = True  # START may erase even if its response is lost.
        progress("starting", 0, len(image))
        reply = await self.request(
            0x401, tlv(0x401, b"\x00" + struct.pack(">I", len(image))), timeout=90
        )
        if len(reply.payload) != 4 or reply.payload[0] != 0:
            raise ProtocolError("OTA START rejected or malformed")
        offered, batch = struct.unpack_from(">HB", reply.payload, 1)
        maximum = self.mtu if classic else 512
        if not 1 <= offered <= maximum or not 1 <= batch <= 32:
            raise ProtocolError("Invalid OTA packet/window size")
        if self.model == "WBS13" and batch != 15:
            raise ProtocolError("WBS13 OTA window differs from the reviewed BLE protocol")
        if self.model == "WBS06" and classic and (offered != 512 or batch != 4):
            raise ProtocolError("WBS06 v551 OTA packet/window differs from the reviewed Classic protocol")
        if classic and offered + 4 > self.transport.max_write:
            # The classic START reply specifies the packet size; silently reducing
            # it would change the acknowledgment window compared with the vendor app.
            raise ProtocolError("Classic OTA packet exceeds the RFCOMM MTU")
        size = min(
            offered,
            self.transport.max_write - (4 if classic else 0),
            self.mtu,
        )
        if not classic and size < 20:
            raise ProtocolError("BLE negotiated write size is too small")
        sent, packets = 0, 0
        while sent < len(image):
            chunk = image[sent : sent + size]
            await self.send(chunk)
            sent += len(chunk)
            packets += 1
            progress("transferring", sent, len(image))
            if packets % batch == 0 and sent < len(image):
                ack = await self.wait(0x402, 60)
                if ack.payload:
                    raise ProtocolError("Invalid OTA progress acknowledgment")
                await asyncio.sleep(0.005 if classic else 0.03)
        # A final full batch may emit progress before the COMPLETE response.
        async with asyncio.timeout(90):
            while True:
                frame = await self.inbox.get()
                if isinstance(frame, Exception):
                    raise frame
                if frame.command == 0x402 and not frame.payload:
                    continue
                if frame.command != 0x403 or frame.payload:
                    raise ProtocolError("Invalid OTA completion response")
                break
        progress("transfer_complete", sent, len(image))
        return dict(
            transferred=True,
            runningFirmwareConfirmed=False,
            nextAction="Reconnect and Probe & Complete Connection",
        )
