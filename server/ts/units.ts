/** Conversions between the stored metric values and the units people see.
 * Weights are always stored in kilograms and heights in centimetres. The Units
 * setting is kept as its weight unit: kg shows metric heights, lb (US) and st
 * (UK) show feet and inches. */
const LB_PER_KG = 2.2046226218487757;
const LB_PER_STONE = 14;

/** Pounds to one decimal, as every page shows them. */
export const kgToPounds = (kg: number): number =>
  Math.round(kg * LB_PER_KG * 10) / 10;

export function kgToStone(kg: number): { stone: number; pounds: number } {
  const tenths = Math.round(kg * LB_PER_KG * 10);
  return {
    stone: Math.floor(tenths / (LB_PER_STONE * 10)),
    pounds: (tenths % (LB_PER_STONE * 10)) / 10,
  };
}

/** Kilograms to two decimals, the precision of the scales. */
export const poundsToKg = (pounds: number, stone = 0): number =>
  Math.round(((stone * LB_PER_STONE + pounds) / LB_PER_KG) * 100) / 100;

/** Whole feet and inches, as people state their height. */
export function cmToFeet(cm: number): { feet: number; inches: number } {
  const total = Math.round(cm / 2.54);
  return { feet: Math.floor(total / 12), inches: total % 12 };
}

/** Whole centimetres, the precision heights are stored with. */
export const feetToCm = (feet: number, inches: number): number =>
  Math.round((feet * 12 + inches) * 2.54);
