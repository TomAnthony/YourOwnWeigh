/** Scale screens shown to a person after a weigh-in (`cs` in the roster):
 * their names, and the rules for reordering and hiding them. */
import type { MessageKey, Translate } from "./i18n.ts";

/** Screen IDs of a roster `cs` list; null when missing or malformed, [] when
 * the person turned every screen off. */
export function screenIds(cs: unknown): number[] | null {
  if (cs === "") return [];
  if (typeof cs !== "string" || !/^\d{1,5}(,\d{1,5}){0,31}$/.test(cs))
    return null;
  return cs.split(",").map(Number);
}

// The ID space is shared by all Withings scales; a model shows only some.
const SCREEN_NAMES: Record<number, MessageKey> = {
  1: "screen.bodyFat",
  2: "screen.bmi",
  3: "screen.heartRate",
  4: "screen.co2",
  5: "screen.umbrella",
  6: "screen.weightTrend",
  7: "screen.bodyFatTrend",
  8: "screen.steps",
  10: "screen.weather",
  11: "screen.weight",
  12: "screen.pulseWaveVelocity",
  13: "screen.heartRateVariability",
  14: "screen.bodyWater",
  15: "screen.boneMass",
  16: "screen.muscleMass",
  18: "screen.vascularAge",
  20: "screen.ecg",
  21: "screen.airQuality",
  22: "screen.visceralFat",
};

export const screenName = (id: number, t: Translate): string =>
  SCREEN_NAMES[id] ? t(SCREEN_NAMES[id]) : t("screen.unknown", { id });

export type ScreenChoice = {
  /** First entry of the list: stands for the weight, which every scale shows
   * first whatever the list says, so it stays in place. */
  fixed: number;
  /** Optional screens the scale shows, in order. */
  shown: number[];
  /** Optional screens the person turned off or can add. */
  hidden: number[];
};

const unique = (ids: number[], fixed: number): number[] =>
  [...new Set(ids)].filter((id) => id !== fixed);

/** What a person can choose on one scale. `base` is the list the scale gets
 * without a choice (Withings import or model default); `chosen` is the stored
 * choice, the optional screens to show in order; `offer` the screens the
 * model offers on top of the base list. Null when there is nothing to
 * choose. */
export function screenChoice(
  base: unknown,
  chosen: unknown,
  offer: readonly number[] = [],
): ScreenChoice | null {
  const ids = screenIds(base);
  if (!ids?.length) return null;
  const [fixed, ...rest] = ids;
  const current = unique(rest, fixed);
  const optional = unique([...current, ...offer], fixed);
  if (!optional.length) return null;
  const picked =
    chosen === null || chosen === undefined ? null : screenIds(chosen);
  const shown = picked
    ? [...new Set(picked)].filter((id) => optional.includes(id))
    : current;
  return {
    fixed,
    shown,
    hidden: optional.filter((id) => !shown.includes(id)),
  };
}

/** The `cs` to send: the base list unless the person made a choice. */
export function shownScreens(
  base: unknown,
  chosen: unknown,
  offer: readonly number[] = [],
): unknown {
  if (chosen === null || chosen === undefined || screenIds(chosen) === null)
    return base;
  const choice = screenChoice(base, chosen, offer);
  return choice ? [choice.fixed, ...choice.shown].join(",") : base;
}

/** Stored form of a submitted choice: the optional screens to show, in
 * order. Null when it matches the base list, so later changes of the base
 * still apply. Rejects screens neither the base list nor the model offer. */
export function chosenScreens(
  base: unknown,
  submitted: number[],
  offer: readonly number[] = [],
): string | null {
  const choice = screenChoice(base, null, offer);
  const optional = choice && [...choice.shown, ...choice.hidden];
  if (
    !choice ||
    !optional ||
    new Set(submitted).size !== submitted.length ||
    submitted.some((id) => !optional.includes(id))
  )
    throw new Error("Invalid screen selection");
  const current = choice.shown;
  return submitted.length === current.length &&
    submitted.every((id, i) => id === current[i])
    ? null
    : submitted.join(",");
}
