import type { Measure } from "./metrics.ts";

export type CompositionUser = {
  height_cm: number;
  /** Years, the same value roster() sends as `agt`. */
  age: number;
  /** Roster `sx`: 0 is male, anything else is treated as female. */
  sex: number;
};

// Fat-ratio and fat-mass branches of the stock v1721 routine at 0x5060. Each
// takes weight in kg, height in cm, 50 kHz impedance in ohms and age in years.
// Constants and operation order are transcribed from the firmware; the
// firmware evaluates them in single precision, here they run in double.

/** Fat ratio in percent, routine at 0x5092. */
function maleChild(w: number, h: number, z: number, age: number): number {
  return (
    ((45.0205383 * w - 12.2514801) / h ** 2 - 0.03168223053216934) * z +
    age * -1.41140103 +
    3.9273641109466553
  );
}

/** Fat ratio in percent, routine at 0x5106. */
function maleAdult(w: number, h: number, z: number, age: number): number {
  return (
    (z * ((0.0156367999 * w + 1.057024) * age + 62.4237289 * w - 1301.724) +
      (8.72429752 * w - 862.454529) * age -
      8463.09961 * w +
      484129) /
      h ** 2 +
    z *
      ((5.94204721e-7 * w - 9.60977704e-5) * age -
        0.000546133786 * w -
        0.0253104605) +
    (-0.000436055096 * w + 0.151708007) * age +
    0.193100095 * w -
    16.5986996
  );
}

/** Fat ratio in percent for athlete mode, routine at 0x4f48; age is unused. */
function maleAthlete(w: number, h: number, z: number): number {
  const raw =
    ((38.154583 * w + 349.959686) * z + 1577.9364 * w - 60099.2031) / h ** 2 +
    (4.07432999e-5 * w - 0.0427945219) * z +
    0.0204880331 * w -
    23.0601425;
  return Math.max(raw * 0.828000009059906 + 0.949999988079071, 3);
}

/** Fat mass in kg, routine at 0x5340. */
function femaleChild(w: number, h: number, z: number, age: number): number {
  return (
    (187.281998 * w + h ** 2 * -0.5430809855461121 + h * -4.7344718 +
      295.1094970703125) /
      z +
    age * -0.00845855568 * w +
    age * -0.00929002743 +
    0.510671973 * w +
    0.09347301721572876
  );
}

/** Fat mass in kg, routine at 0x5428. */
function femaleAdult(w: number, h: number, z: number, age: number): number {
  return (
    ((h ** 2 * -31.57560920715332) / z +
      83.2712708 * w +
      8.10804653 * age -
      2104.7890625) *
    0.01
  );
}

/** Fat mass in kg for athlete mode, routine at 0x2bb14; age is unused. The
 * routine clamps its own fat ratio to 3-75 % before converting to mass. */
function femaleAthleteMass(w: number, h: number, z: number): number {
  const raw =
    ((64.7205811 * w - 2416.30518) * z + -15184.3955 * w + 1451585.62) /
      h ** 2 +
    (43.4830284 / w - 0.472870111) * (h ** 2 / z) +
    (-0.00170561974 * w + 0.126388952) * z +
    1.54989028 * w -
    154.187454;
  return (w * Math.min(Math.max(raw, 3), 75)) / 100;
}

/** Linear blend of the child and adult results for ages 15-17. */
const blend = (child: number, adult: number, age: number) =>
  ((17 - age) * child + (age - 15) * adult) * 0.5;

/** WS-50 (WBS02) computes body fat for its own display but uploads only
 * weight, 50 kHz impedance (type 16, ohms) and heart rate. This ports the
 * stock firmware (v1721) fat routine at 0x5060: male child 0x5092, male adult
 * 0x5106, male athlete 0x4f48, female child 0x5340, female adult 0x5428,
 * female athlete 0x2bb14, branch selection at 0x2bc58. Only the adult-male
 * standard branch is confirmed against the scale's display; the other
 * branches are transcribed from the firmware and not compared with hardware.
 *
 * `mode` is the person's roster `fm & 0x7f`: 3 standard, 4 athlete, 5 adds
 * five percentage points; 0, 1, 2 and 6 make the scale compute no fat, so
 * they give no derived values here either. Derived items carry
 * `derived: true` to tell them from the values the scale uploaded. */
export function ws50Composition(
  measures: Measure[],
  user: CompositionUser,
  mode: number,
): Measure[] {
  const weight = measures.find((m) => m.type === 1);
  const impedance = measures.find((m) => m.type === 16);
  if (!weight || !impedance || impedance.value <= 0) return [];
  if ([0, 1, 2, 6].includes(mode)) return [];
  const w = weight.value * 10 ** weight.unit;
  const z = impedance.value * 10 ** impedance.unit;
  const { height_cm: h, age } = user;
  const bonus = mode === 5 ? 5 : 0;
  let raw: number;
  if (user.sex === 0) {
    if (age <= 15) raw = maleChild(w, h, z, age) + bonus;
    else if (age >= 17)
      raw = mode === 4 ? maleAthlete(w, h, z) : maleAdult(w, h, z, age) + bonus;
    else
      raw = blend(
        maleChild(w, h, z, age) + bonus,
        maleAdult(w, h, z, age) + bonus,
        age,
      );
  } else {
    let mass: number;
    if (age <= 15) mass = femaleChild(w, h, z, age);
    else if (age >= 17)
      mass =
        mode === 4 ? femaleAthleteMass(w, h, z) : femaleAdult(w, h, z, age);
    else
      mass = blend(femaleChild(w, h, z, age), femaleAdult(w, h, z, age), age);
    raw = (mass * 100) / w + bonus;
  }
  const fat = Math.min(Math.max(raw, 3), 75);
  const fatMass = (w * fat) / 100;
  return [
    { type: 6, value: Math.round(fat * 1000), unit: -3, derived: true },
    { type: 8, value: Math.round(fatMass * 1000), unit: -3, derived: true },
    {
      type: 5,
      value: Math.round((w - fatMass) * 1000),
      unit: -3,
      derived: true,
    },
  ];
}
