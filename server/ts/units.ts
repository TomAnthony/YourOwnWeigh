/** Conversions between the stored metric values and the units people see.
 * Weights are always stored in kilograms; pounds and stone only exist in the
 * UI and are shown to a tenth of a pound. */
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
