import test from "node:test";
import assert from "node:assert/strict";
import {
  cmToFeet,
  feetToCm,
  kgToPounds,
  kgToStone,
  poundsToKg,
} from "../units.ts";

test("pounds and stone survive the round trip through stored kilograms", () => {
  for (let tenths = 45; tenths <= 11020; tenths++) {
    const pounds = tenths / 10;
    assert.equal(kgToPounds(poundsToKg(pounds)), pounds);
    const split = kgToStone(poundsToKg(pounds));
    assert.ok(split.pounds < 14);
    assert.equal(Math.round((split.stone * 14 + split.pounds) * 10), tenths);
  }
});

test("stone carries instead of showing 14 pounds", () => {
  assert.deepEqual(kgToStone(poundsToKg(13.9)), { stone: 0, pounds: 13.9 });
  assert.deepEqual(kgToStone(poundsToKg(0, 11)), { stone: 11, pounds: 0 });
  assert.deepEqual(kgToStone(69.85), { stone: 11, pounds: 0 });
});

test("feet and inches survive the round trip through stored centimetres", () => {
  for (let inches = 32; inches <= 98; inches++) {
    const height = { feet: Math.floor(inches / 12), inches: inches % 12 };
    assert.deepEqual(cmToFeet(feetToCm(height.feet, height.inches)), height);
  }
  // 182 cm is 71.7 inches: carry into the next foot, never 5 ft 12 in.
  assert.deepEqual(cmToFeet(182), { feet: 6, inches: 0 });
});
