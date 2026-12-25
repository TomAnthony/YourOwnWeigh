/** Supported scale models: the single registry behind every model branch.
 * `transport` and `hash` are literal unions, not booleans: the Wi-Fi session
 * protocol is selected from the enrolled device's model, never from caller
 * input.
 */
export type ScaleTransport = "ble" | "classic";
export type SessionHash = "md5" | "sha256";

export interface ScaleModel {
  transport: ScaleTransport;
  hash: SessionHash;
  /** Hash marker the device sends alongside the digest. */
  hashParam: { name: string; value: string } | null;
  hashLength: number;
  label: string;
  /** Display name on the Scales page. */
  fullLabel: string;
  /** Regex the enrolled device export's name must match. */
  namePattern: string;
  /** Device export schema accepted at enrollment. */
  exportFormat: "YOW-BLE-device-v1" | "YOW-Classic-device-v1";
  /** Bootloader version accepted at enrollment. */
  bootloader: number;
  /** Firmware versions accepted at enrollment. */
  enrolledFirmware: readonly number[];
  /** Owner-firmware versions that enable server write (http-only for classic). */
  ownerFirmware: readonly number[];
  hostnameLimit: number;
  /** Classic models count as ready without imported settings fixtures and keep
   * their on-scale settings: the config form changes only the name, the time
   * zone and, with `classicRoster`, roster delivery. */
  classicGates: boolean;
  /** Build the roster from selected household users, without vendor import. */
  localRoster: boolean;
  /** Classic-transport model that accepts the roster in the session reply. */
  classicRoster: boolean;
  /** Built-in rechargeable battery (charge) rather than replaceable cells. */
  rechargeable: boolean;
  /** Screens people can reorder, hide and add, after the fixed weight
   * screen; null turns the choice off. Needs a screen list that reaches the
   * scale from the roster alone; set only for models where a changed list
   * was confirmed on hardware. Hidden screens are offered in this order. */
  screens: readonly number[] | null;
  /** The scale measures body composition only when the list has a body fat,
   * water, bone or muscle screen. The screen choice then warns about it; set
   * only for models where this was confirmed on hardware. */
  compositionNeedsScreen: boolean;
  /** The scale picks its body-fat calculation from each person's body type. */
  bodyTypes: boolean;
  /** Scale-wide setup settings (`imt`, `f`, `g`) for a scale with no
   * capture of its own; a stored capture supplies its own values.
   * Null sends none of them and leaves the scale's stored values alone. */
  scaleSettings: { imt: number; f: number; g: number } | null;
}

// A scale gets imt, f and g together when it is first set up, and a factory
// reset clears them; without them a Body+ stops measuring body composition
// (#82). Sent only to a scale with no capture of its own. g is standard gravity in
// 1e-4 m/s². A Body+ normally has no capture, so it gets these, standard
// gravity included.
const SETUP_DEFAULTS = { imt: 1, f: 0, g: 98067 } as const;

export const SCALE_MODELS: Record<string, ScaleModel> = {
  WBS06: {
    transport: "ble",
    hash: "sha256",
    hashParam: { name: "hashmethod", value: "sha256" },
    hashLength: 64,
    label: "Body (WBS06)",
    fullLabel: "Body Scale (WBS06)",
    namePattern: "^Body$",
    exportFormat: "YOW-BLE-device-v1",
    bootloader: 4,
    enrolledFirmware: [1181, 123, 124, 125, 126, 127],
    ownerFirmware: [123, 124, 125, 126, 127],
    hostnameLimit: 48,
    classicGates: false,
    localRoster: false,
    classicRoster: false,
    rechargeable: false,
    screens: null,
    compositionNeedsScreen: false,
    bodyTypes: false,
    scaleSettings: null,
  },
  WBS13: {
    transport: "ble",
    hash: "sha256",
    hashParam: { name: "hashmethod", value: "sha256" },
    hashLength: 64,
    label: "Body Smart (WBS13)",
    fullLabel: "Body Smart (WBS13)",
    namePattern: "^Body Smart$",
    exportFormat: "YOW-BLE-device-v1",
    bootloader: 2,
    enrolledFirmware: [100, 101, 102, 103],
    ownerFirmware: [100, 101, 102, 103],
    hostnameLimit: 48,
    classicGates: false,
    localRoster: true,
    classicRoster: false,
    rechargeable: false,
    screens: null,
    compositionNeedsScreen: false,
    bodyTypes: false,
    scaleSettings: null,
  },
  WBS04: {
    transport: "ble",
    hash: "sha256",
    hashParam: { name: "hashmethod", value: "sha256" },
    hashLength: 64,
    label: "Body Cardio (WBS04)",
    fullLabel: "Body Cardio (WBS04)",
    namePattern: "^Body Cardio$",
    exportFormat: "YOW-BLE-device-v1",
    bootloader: 12,
    enrolledFirmware: [2231, 100, 101, 102],
    ownerFirmware: [100, 101, 102],
    hostnameLimit: 48,
    classicGates: false,
    localRoster: false,
    classicRoster: false,
    rechargeable: true,
    // The screens the Withings app offers a Body Cardio: heart rate, pulse wave
    // velocity, weight trend, fat, water, bone, muscle, weather, BMI, steps,
    // vascular age.
    screens: [3, 12, 6, 1, 14, 15, 16, 10, 2, 8, 18],
    compositionNeedsScreen: false,
    bodyTypes: true,
    // The firmware takes imt, f and g in its session settings, and the scale
    // gets them when it is first set up.
    scaleSettings: SETUP_DEFAULTS,
  },
  WBS05: {
    transport: "ble",
    hash: "sha256",
    hashParam: { name: "hashmethod", value: "sha256" },
    hashLength: 64,
    label: "Body+ (WBS05)",
    fullLabel: "Body+ (WBS05)",
    namePattern: "^Body\\+$",
    exportFormat: "YOW-BLE-device-v1",
    bootloader: 6,
    enrolledFirmware: [1651, 100],
    ownerFirmware: [100],
    hostnameLimit: 48,
    classicGates: false,
    localRoster: true,
    classicRoster: false,
    rechargeable: false,
    // The screens confirmed on a Body+: weight trend, fat, water, bone,
    // muscle. Weather and steps are listed for when the server sends their
    // data; the scale skips them until then. BMI is the fixed first screen,
    // listed as in the WBS04 entry.
    screens: [6, 1, 14, 15, 16, 10, 2, 8],
    compositionNeedsScreen: true,
    bodyTypes: true,
    // Confirmed on a factory-reset Body+ (#82).
    scaleSettings: SETUP_DEFAULTS,
  },
  WBS05S: {
    // Later Body+ hardware (bootloader 8), own container, same "Body+"
    // advertised name as WBS05. v100 adds a WPP owner-write (command 0x170): the
    // injected handler writes the host into DBLIB item 2, which the stock URL
    // builder already reads, so the server is set over BLE (no DNS redirect) and
    // ownerFirmware enables server write for v100. It mirrors owner_firmware=(100,)
    // in the Python bridge's registry.py. Owner writes need the scale's setup mode.
    transport: "ble",
    hash: "sha256",
    hashParam: { name: "hashmethod", value: "sha256" },
    hashLength: 64,
    label: "Body+ (WBS05S)",
    fullLabel: "Body+ (WBS05S)",
    namePattern: "^Body\\+$",
    exportFormat: "YOW-BLE-device-v1",
    bootloader: 8,
    enrolledFirmware: [171, 100],
    ownerFirmware: [100],
    hostnameLimit: 48,
    classicGates: false,
    localRoster: true,
    classicRoster: false,
    rechargeable: false,
    screens: null,
    compositionNeedsScreen: false,
    bodyTypes: true,
    // Same product as WBS05.
    scaleSettings: SETUP_DEFAULTS,
  },
  WBS03: {
    transport: "classic",
    hash: "md5",
    hashParam: null,
    hashLength: 32,
    label: "WS-30 (WBS03)",
    fullLabel: "Wireless Scale (WBS03 / WS-30)",
    namePattern: "WS-?30",
    exportFormat: "YOW-Classic-device-v1",
    bootloader: 15,
    enrolledFirmware: [921, 100, 101, 102],
    ownerFirmware: [100, 101, 102],
    hostnameLimit: 59,
    classicGates: true,
    localRoster: false,
    classicRoster: false,
    rechargeable: false,
    screens: null,
    compositionNeedsScreen: false,
    bodyTypes: false,
    scaleSettings: null,
  },
  WBS02: {
    transport: "classic",
    hash: "md5",
    hashParam: null,
    hashLength: 32,
    label: "WS-50 (WBS02)",
    fullLabel: "Smart Body Analyzer (WBS02)",
    namePattern: "WS-?50",
    exportFormat: "YOW-Classic-device-v1",
    bootloader: 12,
    enrolledFirmware: [1721, 1023, 1024],
    ownerFirmware: [1023, 1024],
    hostnameLimit: 59,
    classicGates: true,
    localRoster: false,
    classicRoster: true,
    rechargeable: false,
    // The screens Withings sends a WS-50 in its roster: weight trend, fat,
    // weather, heart rate, CO2, umbrella, steps.
    screens: [6, 1, 10, 3, 4, 5, 8],
    compositionNeedsScreen: false,
    bodyTypes: false,
    scaleSettings: null,
  },
};

/** Body+ (WBS05) and its later WBS05S revision are one product: weight and
 * composition screens, no heart-rate sensor, the same vendor defaults. */
export function isBodyPlus(model: string | null | undefined): boolean {
  return model === "WBS05" || model === "WBS05S";
}

/** The short product name alone ("Body+", "WS-50"), without the model code. */
export function productName(model: string | null | undefined): string | null {
  return scaleModel(model)?.label.replace(/ \(.*\)$/, "") ?? null;
}

export function scaleModel(model: string | null | undefined): ScaleModel | null {
  return model != null && Object.hasOwn(SCALE_MODELS, model) ? SCALE_MODELS[model] : null;
}
