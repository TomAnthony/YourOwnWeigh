"""Explicit UI demonstration backend. Never opens Bluetooth or writes hardware."""

import asyncio

from .models.protocol import ProtocolError
from .models.registry import MODELS, spec
from .models.session import ScaleSession, timestamp


class Backend:
    def __init__(self, model):
        if model not in MODELS:
            raise ValueError("Unsupported model")
        self.model, self.stop = model, asyncio.Event()

    async def scan(self, seconds, found):
        await asyncio.sleep(0.1)
        found(
            dict(
                deviceId="demo-scale",
                name=f"Demo {spec(self.model).display}",
                rssi=-45,
                modelCandidate=self.model,
                presence="seen",
            )
        )


_SIM_PROFILE = {
    "WBS05": dict(firmware=1651),
    # Starts on stock 171 so the dry-run shows the stock->flash->config
    # progression; install() remaps it to the YOW version 100.
    "WBS05S": dict(firmware=171),
    "WBS06": dict(firmware=127),
    "WBS13": dict(firmware=1311),
    "WBS03": dict(firmware=102),
    # Starts on stock 2231 so the dry-run shows the real stock->flash->config
    # progression; install() flips it to the YOW owner version.
    "WBS04": dict(firmware=2231),
    "WBS02": dict(firmware=1721),
}


# Firmware "installed" on each demo scale for the life of the bridge process.
# A reconnect creates a new Session, which must still see the flashed version.
_INSTALLED = {}


class Session(ScaleSession):
    def __init__(self, model):
        super().__init__(model, self)
        self.server = dict(supported=True, unset=True)
        self.ssid = "Demo Wi-Fi"
        self.secondary_ssid = b""
        self.firmware = _INSTALLED.get(model, _SIM_PROFILE[model]["firmware"])

    async def probe(self):
        s = spec(self.model)
        # Keep the demo MAC hex-only even for a model whose code ends in a
        # letter (e.g. WBS05S); the real identity MAC is always hex.
        tail = self.model[-2:].lower()
        if not all(c in "0123456789abcdef" for c in tail):
            tail = "5d"
        self.identity = dict(
            name=s.display,
            model=self.model,
            mac="02" + "0" * 8 + tail,
            secret="0123456789abcdef",
            hardwareVersion=0xFFFFFF if s.hardware is not None else 0,
            firmwareVersion=self.firmware,
            bootloaderVersion=s.bootloader,
            rescueVersion=0xFFFFFF,
            identifier="simulation",
            # A firmware outside the model's known set stays unsupported, so
            # capabilities() disables every write and OTA, as on hardware.
            supported=self.firmware in s.known_firmware,
            observedAt=timestamp(),
        )
        return self.public_identity()

    async def disconnect(self):
        pass

    async def complete_setup(self):
        return dict(acknowledged=True, expectedDisconnect=True)

    async def read_server(self):
        return self.server

    async def read_wifi(self):
        return dict(ssid=self.ssid, supported=True, observedAt=timestamp())

    async def _read_wifi_record(self):
        ssid = self.ssid.encode("utf-8")
        return bytes([len(ssid)]) + ssid + b"\x00"

    async def owner(self, value):
        if self.capabilities().get("secondaryWifi") and value[:2] in (b"\x01\x10", b"\x01\x11"):
            if value[1] == 0x11:
                self.secondary_ssid = value[3:3+value[2]]
            status = 2 if value[1] == 0x10 and not self.secondary_ssid else 0
            return bytes([1, value[1], status, len(self.secondary_ssid)]) + self.secondary_ssid
        raise ValueError("Unsupported demonstration owner command")

    async def set_server(self, host, transport):
        from .models.session import hostname

        if transport not in self.capabilities()["serverTransports"]:
            raise ValueError("Unsupported transport")
        self.server = dict(
            host=hostname(host, self.capabilities()["hostnameMaxBytes"]),
            transport=transport,
            supported=True,
            unset=False,
        )
        return {**self.server, "readbackMatches": True, "observedAt": timestamp()}

    async def connect_wifi(self, ssid, password):
        self.ssid = ssid
        return dict(
            ssid=ssid,
            storedSsidMatches=True,
            joinStatus="success",
            observedAt=timestamp(),
        )

    async def set_time(self, **fields):
        return dict(acknowledged=True)

    async def install(self, image, progress):
        if not self.capabilities()["ota"]:
            raise ProtocolError("Unqualified source firmware; OTA is unavailable")
        self.ota_started = True
        for i in range(11):
            progress("transferring", len(image) * i // 10, len(image))
            await asyncio.sleep(0.1)
        # Model the reboot into YOW firmware so a re-probe reflects the new
        # version and server config becomes available (WBS06/WBS04).
        # Preserve the upstream WBS04 demo's HTTPS-capable release.
        self.firmware = 101 if self.model == "WBS04" else spec(self.model).owner_firmware[-1]
        _INSTALLED[self.model] = self.firmware
        return dict(transferred=True, simulated=True, runningFirmwareConfirmed=False)
