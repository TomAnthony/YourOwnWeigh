import test from "node:test";
import assert from "node:assert/strict";
import { kgToPounds, kgToStone, poundsToKg } from "../units.ts";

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
