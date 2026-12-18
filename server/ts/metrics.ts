/** Known public Withings metric IDs. Unknown IDs remain available as raw measures.
 * Raw measures retain the exact wire integer/exponent representation; named API
 * values are JSON numbers so clients need no locale-dependent text parsing.
 */
export const METRICS = [
  { type: 1, key: "weight_kg", label: "Weight", unit: "kg" },
  { type: 8, key: "fat_mass_kg", label: "Fat Mass", unit: "kg" },
  { type: 6, key: "fat_ratio_pct", label: "Body Fat", unit: "%" },
  { type: 5, key: "fat_free_mass_kg", label: "Fat-Free Mass", unit: "kg" },
  { type: 76, key: "muscle_mass_kg", label: "Muscle Mass", unit: "kg" },
  { type: 77, key: "water_mass_kg", label: "Water Mass", unit: "kg" },
  { type: 88, key: "bone_mass_kg", label: "Bone Mass", unit: "kg" },
  { type: 11, key: "heart_rate_bpm", label: "Heart Rate", unit: "bpm" },
  {
    type: 170,
    key: "visceral_fat_index",
    label: "Visceral Fat Index",
    unit: "index",
  },
  {
    type: 226,
    key: "basal_metabolic_rate_kcal",
    label: "Basal Metabolic Rate",
    unit: "kcal/day",
  },
  {
    type: 227,
    key: "metabolic_age_years",
    label: "Metabolic Age",
    unit: "years",
  },
  {
    type: 91,
    key: "pulse_wave_velocity_mps",
    label: "Pulse Wave Velocity",
    unit: "m/s",
  },
  {
    type: 155,
    key: "vascular_age_years",
    label: "Vascular Age",
    unit: "years",
  },
] as const;
export type Metric = (typeof METRICS)[number];
// A WBS04 sends vascular age 0 when it cannot work one out (for example
// without a birth date). Stored measures keep it; it is not shown as an age.
const ZERO_MEANS_NONE = [155];
const HAS_VALUE_SQL = `NOT (json_extract(m.value,'$.type') IN (${ZERO_MEANS_NONE.join(",")}) AND json_extract(m.value,'$.value')=0)`;
export function hasValue(measure: { type: number; value: number }): boolean {
  return !(ZERO_MEANS_NONE.includes(measure.type) && measure.value === 0);
}
/** SQL condition on readings `r` that holds a value for this metric; type 1
 * also matches the original weight columns. Bind the metric for other types. */
export function readingHasMetricSql(metric: number): string {
  return metric === 1
    ? "r.weight_value IS NOT NULL"
    : `EXISTS (SELECT 1 FROM json_each(r.measures_json) m WHERE json_extract(m.value,'$.type')=? AND ${HAS_VALUE_SQL})`;
}
export type Measure = {
  type: number;
  value: number;
  unit: number;
  position?: number;
  [key: string]: unknown;
};

export function metricValue(value: number, exponent: number): number {
  if (
    !Number.isSafeInteger(value) ||
    !Number.isInteger(exponent) ||
    exponent < -12 ||
    exponent > 12
  )
    throw new Error("Invalid stored measurement");
  // Parse the decimal value once, avoiding rounding from multiplying by an
  // already-rounded binary fraction such as 10 ** -3. Number parsing does not
  // depend on the locale.
  return Number(`${value}e${exponent}`);
}
export function storedMeasures(row: Record<string, any>): Measure[] {
  const parsed = JSON.parse(row.measures_json);
  return Array.isArray(parsed) ? parsed : [];
}
/** Keep free-form sensor metadata bounded before hashing or restoring it. */
export function validateMetricJson(value: unknown, depth = 0): void {
  if (depth > 16 || (typeof value === "number" && !Number.isFinite(value)))
    throw new Error("invalid metric metadata");
  if (value && typeof value === "object")
    for (const child of Object.values(value))
      validateMetricJson(child, depth + 1);
}
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function validateStoredMetrics(row: Record<string, any>): void {
  const measures = JSON.parse(row.measures_json);
  validateMetricJson(measures);
  if (
    !Array.isArray(measures) ||
    measures.length > 32 ||
    measures.some(
      (m) =>
        !m ||
        typeof m !== "object" ||
        !Number.isSafeInteger(m.type) ||
        m.type < 1 ||
        m.type > 0xffff ||
        !Number.isSafeInteger(m.value) ||
        m.value < -(2 ** 31) ||
        m.value >= 2 ** 31 ||
        !Number.isSafeInteger(m.unit) ||
        m.unit < -12 ||
        m.unit > 12 ||
        (m.position !== undefined &&
          (!Number.isSafeInteger(m.position) ||
            m.position < 0 ||
            m.position > 0xffff)),
    )
  )
    throw new Error("Invalid stored measures");
  const weight = measures.find((m) => m.type === 1);
  if (
    weight &&
    (weight.value !== row.weight_value || weight.unit !== row.weight_unit)
  )
    throw new Error("Stored weight does not match measures");
  if (row.weight_value === null && (!measures.length || weight))
    throw new Error("Invalid metric-only reading");
  if (row.group_json !== null) {
    // A captured group is authoritative: heart-rate-only uploads cannot gain
    // a weight via the legacy columns during restore. Older ungrouped rows
    // can still use their original weight columns without a type-1 measure.
    if (row.weight_value !== null && !weight)
      throw new Error("Stored weight does not match measures");
    const group = JSON.parse(row.group_json);
    validateMetricJson(group);
    if (
      !group ||
      Array.isArray(group) ||
      group.meastime !== row.meastime ||
      canonical(group.measures) !== canonical(measures)
    )
      throw new Error("Invalid stored measurement group");
  }
}
export function namedMetrics(row: Record<string, any>): Record<string, number> {
  const measures = storedMeasures(row);
  return Object.fromEntries(
    METRICS.flatMap((metric) => {
      const found = measures.filter(
        (m) => m.type === metric.type && hasValue(m),
      );
      if (metric.type === 1 && !found.length && row.weight_value != null)
        return [
          [
            metric.key,
            metricValue(Number(row.weight_value), Number(row.weight_unit)),
          ],
        ];
      // Segmented readings must remain individually identifiable in measures;
      // don't arbitrarily choose a body segment as a whole-body metric.
      return found.length === 1
        ? [[metric.key, metricValue(found[0].value, found[0].unit)]]
        : [];
    }),
  );
}
const HEALTH_SYNC_KEYS = [
  "weight_kg",
  "bmi",
  "fat_ratio_pct",
  "fat_free_mass_kg",
] as const;
/** Metrics a health-sync client can acknowledge, in the order `next` offers
 * them. `type` is the Withings measure type of a received value; `bmi` has none
 * because it is only ever calculated, so it is not part of `METRICS`. */
export const HEALTH_SYNC_METRICS = HEALTH_SYNC_KEYS.map((key) => ({
  key,
  type: METRICS.find((m) => m.key === key)?.type,
}));
export type HealthSyncMetric = (typeof HEALTH_SYNC_KEYS)[number];
export function isHealthSyncMetric(key: unknown): key is HealthSyncMetric {
  return HEALTH_SYNC_KEYS.some((k) => k === key);
}
/** Metrics seen in readings: all, one person, or a set of people plus
 * (optionally) readings that no person owns yet. */
export async function observedMetrics(
  db: D1Database,
  who?: number | { userIds: number[]; unassigned: boolean },
): Promise<Metric[]> {
  let where = "";
  const args: number[] = [];
  if (typeof who === "number") {
    where = " AND r.user_id=?";
    args.push(who);
  } else if (who) {
    where = ` AND (r.user_id IN (${who.userIds.map(() => "?").join(",") || "NULL"})${who.unassigned ? " OR r.user_id IS NULL" : ""})`;
    args.push(...who.userIds);
  }
  const result = await db
    .prepare(
      "SELECT DISTINCT json_extract(m.value,'$.type') AS type FROM readings r, json_each(r.measures_json) m WHERE " +
        HAS_VALUE_SQL +
        where,
    )
    .bind(...args)
    .all<{ type: number }>();
  const seen = new Set([1, ...result.results.map((r) => r.type)]);
  return METRICS.filter((m) => seen.has(m.type));
}
