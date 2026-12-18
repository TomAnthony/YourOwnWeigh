/** Import one person's history from a Withings data export ("Download my
 * data"): the ZIP itself or its weight.csv, bp.csv and pwv.csv.
 *
 * The CSV parsing, the column mapping and the import hash scheme are based on
 * rworne/YOW-CSV-Importer (https://github.com/rworne/YOW-CSV-Importer, #56),
 * used under the MIT License:
 *
 * Copyright (c) 2026 Robert Worne
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {
  healthSyncValues,
  metricValue,
  validateStoredMetrics,
} from "./metrics.ts";

export type Measure = { type: number; value: number; unit: number };
export type Group = { meastime: number; measures: Measure[] };
/** `owner` is the short name from the export's `data_<short name>_<time>` folder. */
export type ExportFile = { name: string; text: string; owner?: string };
export type Note = { source: string; reason: string };
type Field = { index: number; id: number; factor: number };

/** Upload limit for a ZIP or CSVs, and for each CSV once unpacked. */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const MAX_CSV_BYTES = 16 * 1024 * 1024;
/** Heart rate and pulse wave velocity are stored with their own timestamps,
 * a little after the weight. They join the nearest weigh-in this close. */
export const ATTACH_SECONDS = 300;
/** An existing reading this close with the same values counts as the same
 * weigh-in, whatever its origin (an earlier import or the scale itself). */
export const DUPLICATE_SECONDS = 60;
const CSV_NAMES = ["weight.csv", "bp.csv", "pwv.csv"];

const aliases: Record<number, string[]> = {
  1: [
    "weight",
    "body weight",
    "gewicht",
    "korpergewicht",
    "poids",
    "peso",
    "lichaamsgewicht",
  ],
  5: [
    "fat free mass",
    "lean mass",
    "lean body mass",
    "fettfreie masse",
    "masse maigre",
  ],
  6: [
    "fat ratio",
    "fat percentage",
    "fat percent",
    "body fat",
    "body fat percentage",
    "korperfett",
    "korperfettanteil",
    "fettanteil",
  ],
  8: [
    "fat mass",
    "body fat mass",
    "fettmasse",
    "masse grasse",
    "masa grasa",
    "massa grassa",
    "vetmassa",
  ],
  76: [
    "muscle mass",
    "muskelmasse",
    "masse musculaire",
    "masa muscular",
    "massa muscolare",
  ],
  77: [
    "water mass",
    "hydration",
    "body water",
    "water",
    "korperwasser",
    "wasser",
    "wassermasse",
    "wasseranteil",
    "hydratation",
    "hydratation du corps",
  ],
  88: [
    "bone mass",
    "knochenmasse",
    "masse osseuse",
    "masa osea",
    "massa ossea",
  ],
  11: [
    "heart rate",
    "heartrate",
    "pulse",
    "herzfrequenz",
    "puls",
    "frequence cardiaque",
  ],
  91: [
    "value",
    "wert",
    "pwv",
    "pulse wave velocity",
    "pulswellengeschwindigkeit",
    "valeur",
  ],
};

function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[-_\s]+/g, " ")
    .trim();
}

function field(header: string, index: number, file: string): Field | undefined {
  const label = header.replace(/\s*[(\[].*$/, "").trim();
  const unit = header.slice(label.length).replace(/[()\[\]\s]/g, "");
  const match = Object.entries(aliases).find(([, names]) =>
    names.includes(label),
  );
  if (!match) return;
  let id = Number(match[0]);
  // Each file holds only its own kind: heart rate in bp.csv, PWV in pwv.csv.
  if (
    file === "bp.csv"
      ? id !== 11
      : file === "pwv.csv"
        ? id !== 91
        : [11, 91].includes(id)
  )
    return;
  if (id === 8 && unit === "%") id = 6;
  if (id === 6 && ["kg", "lb", "lbs", "g"].includes(unit)) id = 8;
  if (
    (id === 11 && ["", "bpm", "schlage/min", "s/min"].includes(unit)) ||
    (id === 91 && ["", "m/s"].includes(unit)) ||
    (id === 6 && unit === "%")
  )
    return { index, id, factor: 1 };
  if (![6, 11, 91].includes(id)) {
    const factor = new Map([
      ["kg", 1],
      ["g", 0.001],
      ["lb", 0.45359237],
      ["lbs", 0.45359237],
    ]).get(unit);
    if (factor) return { index, id, factor };
  }
  throw new Error(`Unknown unit for column ${header}`);
}

/** RFC 4180 records with quoted cells, a BOM and `,` `;` or tab separators. */
function records(text: string): string[][] {
  const data = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").trimEnd();
  const first = data.split("\n", 1)[0];
  const sep = [",", ";", "\t"].sort(
    (a, b) => first.split(b).length - first.split(a).length,
  )[0];
  const result: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false,
    closed = false;
  for (let i = 0; i <= data.length; i++) {
    const c = data[i] ?? "\n";
    if (quoted) {
      if (c !== '"') cell += c;
      else if (data[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === sep || c === "\n") {
      row.push(cell.trim());
      cell = "";
      closed = false;
      if (c === "\n") {
        if (row.some(Boolean)) result.push(row);
        row = [];
      }
    } else if (c === '"' && !cell && !closed) quoted = true;
    else if (c === '"' || (closed && !/\s/.test(c)))
      throw new Error("Malformed CSV quoting");
    else cell += c;
  }
  if (quoted || !result.length) throw new Error("Empty or truncated CSV");
  return result;
}

/** Withings writes local wall-clock time; `zone` says which. An explicit
 * offset in the text wins. Times that do not exist or occur twice at a
 * daylight saving change are rejected rather than guessed. */
function clock(zone: string) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const local = (ms: number) => {
    const p = Object.fromEntries(
      fmt.formatToParts(ms).map((x) => [x.type, Number(x.value)]),
    );
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
  return (stamp: string): number => {
    const match =
      /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(
        stamp,
      ) ??
      /^(\d{1,2})\.(\d{1,2})\.(\d{4}),?\s+(\d{1,2}):(\d{2}):(\d{2})()$/.exec(
        stamp,
      );
    if (!match) throw new Error("Expected a date and time with seconds");
    let [, a, b, c, h, m, s, tz] = match;
    const [year, month, day] = a.length === 4 ? [+a, +b, +c] : [+c, +b, +a];
    const wall = Date.UTC(year, month - 1, day, +h, +m, +s);
    const check = new Date(wall);
    if (
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day ||
      +h > 23 ||
      +m > 59 ||
      +s > 59
    )
      throw new Error("Invalid date or time");
    let instant = wall;
    if (!tz) {
      const offsets = new Set(
        [-86400000, 0, 86400000].map((d) => local(wall + d) - (wall + d)),
      );
      const times = [...offsets]
        .map((o) => wall - o)
        .filter((t) => local(t) === wall);
      if (times.length !== 1)
        throw new Error("Time is missing or repeated at a clock change");
      instant = times[0];
    } else if (tz.toUpperCase() !== "Z") {
      const hours = +tz.slice(1, 3),
        minutes = +tz.slice(-2);
      if (hours > 23 || minutes > 59) throw new Error("Invalid time offset");
      instant -= (tz[0] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60000;
    }
    const seconds = instant / 1000;
    // Same range the scale path trusts: 2000-01-01 up to a day ahead.
    if (seconds < 946684800 || seconds > Date.now() / 1000 + 86400)
      throw new Error("Time outside the supported range");
    return seconds;
  };
}

function measure(f: Field, raw: string): Measure {
  if (!/^\d+(?:[.,]\d+)?$/.test(raw))
    throw new Error(`Invalid number for metric ${f.id}`);
  const n = Number(raw.replace(",", ".")) * f.factor;
  if (
    ((f.id === 1 || f.id === 11 || f.id === 91) && !n) ||
    (f.id === 6 && n > 100) ||
    (f.id === 11 && !Number.isInteger(n))
  )
    throw new Error(`Invalid value for metric ${f.id}`);
  // The most precise decimal exponent that fits a signed 32-bit value.
  for (let digits = 12; digits >= 0; digits--) {
    let value = Math.round(n * 10 ** digits);
    if (value > 2147483647) continue;
    if (n && !value) break;
    let unit = digits ? -digits : 0;
    while (unit < 0 && value % 10 === 0) {
      value /= 10;
      unit++;
    }
    return { type: f.id, value, unit };
  }
  throw new Error(`Value out of range for metric ${f.id}`);
}

type Bucket = {
  values: Map<number, Measure>;
  sources: string[];
  conflict: boolean;
};
const emptyBucket = (): Bucket => ({
  values: new Map(),
  sources: [],
  conflict: false,
});
type Extra = { time: number; measure: Measure; source: string };

/** Turn the CSVs into measurement groups. Rows of weight.csv at the same
 * second merge; contradicting values at one second are left out and noted.
 * Heart rate and PWV join the nearest weigh-in up to ATTACH_SECONDS away that
 * lacks that value; the rest become readings without a weight. Rows with a
 * blood pressure are cuff readings and are skipped. */
export function convertExport(files: ExportFile[], zone: string) {
  const parse = clock(zone);
  const weighIns = new Map<number, Bucket>();
  const extras: Extra[] = [];
  const notes: Note[] = [];
  let pressureRows = 0;
  for (const file of files) {
    const name = file.name.toLowerCase();
    const [header, ...rows] = records(file.text);
    const labels = header.map(normalize);
    const date = labels.findIndex((x) =>
      /^(date|datum|date and time|datum und uhrzeit|timestamp|zeitstempel|fecha|data)$/.test(
        x,
      ),
    );
    const pressure = labels
      .map((x, i) => (/^(systol|diastol|sys\b|dia\b)/.test(x) ? i : -1))
      .filter((i) => i >= 0);
    const columns = labels
      .map((x, i) => field(x, i, name))
      .filter((f): f is Field => !!f);
    if (
      date < 0 ||
      !columns.length ||
      (name === "weight.csv" && !columns.some((x) => x.id === 1))
    )
      throw new Error(`${name}: expected columns are missing`);
    if (name === "bp.csv" && pressure.length < 2)
      throw new Error("bp.csv: expected columns are missing");
    rows.forEach((row, i) => {
      const source = `${name} #${i + 2}`;
      try {
        if (row.length !== header.length)
          throw new Error("Column count does not match");
        if (pressure.some((j) => row[j])) {
          pressureRows++;
          return;
        }
        const time = parse(row[date]);
        const items = columns
          .filter((f) => row[f.index])
          .map((f) => measure(f, row[f.index]));
        if (
          !items.length ||
          (name === "weight.csv" && !items.some((x) => x.type === 1))
        )
          throw new Error("No measurement in this row");
        if (name !== "weight.csv") {
          for (const item of items)
            extras.push({ time, measure: item, source });
          return;
        }
        const bin = weighIns.get(time) ?? emptyBucket();
        for (const item of items) {
          const old = bin.values.get(item.type);
          if (old && (old.unit !== item.unit || old.value !== item.value))
            bin.conflict = true;
          bin.values.set(item.type, item);
        }
        bin.sources.push(source);
        weighIns.set(time, bin);
      } catch (error) {
        notes.push({
          source,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
  for (const [time, bin] of weighIns)
    if (bin.conflict) {
      notes.push({
        source: bin.sources.join(", "),
        reason: "Conflicting values at the same time",
      });
      weighIns.delete(time);
    }
  const times = [...weighIns.keys()].sort((a, b) => a - b);
  const alone = new Map<number, Bucket>();
  for (const extra of extras.sort((a, b) => a.time - b.time)) {
    const nearest = times
      .filter(
        (t) =>
          Math.abs(t - extra.time) <= ATTACH_SECONDS &&
          !weighIns.get(t)!.values.has(extra.measure.type),
      )
      .sort(
        (a, b) => Math.abs(a - extra.time) - Math.abs(b - extra.time) || a - b,
      )[0];
    const bin =
      nearest !== undefined
        ? weighIns.get(nearest)!
        : (alone.get(extra.time) ?? emptyBucket());
    const old = bin.values.get(extra.measure.type);
    if (
      old &&
      (old.value !== extra.measure.value || old.unit !== extra.measure.unit)
    )
      bin.conflict = true;
    bin.values.set(extra.measure.type, extra.measure);
    bin.sources.push(extra.source);
    if (nearest === undefined) alone.set(extra.time, bin);
  }
  const groups: Group[] = [];
  for (const [meastime, bin] of [...weighIns, ...alone]) {
    if (bin.conflict) {
      notes.push({
        source: bin.sources.join(", "),
        reason: "Conflicting values at the same time",
      });
      continue;
    }
    groups.push({
      meastime,
      measures: [...bin.values.values()].sort((a, b) => a.type - b.type),
    });
  }
  groups.sort((a, b) => a.meastime - b.meastime);
  return { groups, notes, pressureRows };
}

const SEVERAL_PEOPLE =
  "The export holds more than one person; upload one person's export";
/** File name without folders, lower case, and without the " (1)" a browser
 * adds to a repeated download. */
function csvName(path: string): string {
  return path
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/ \(\d+\)(?=\.csv$)/, "");
}
/** Pick weight.csv, bp.csv and pwv.csv from uploaded CSVs or a ZIP. A ZIP
 * must hold one person's export; nested folders are fine. */
export async function exportFiles(uploads: File[]): Promise<ExportFile[]> {
  const found = new Map<string, ExportFile>();
  const add = (path: string, text: string) => {
    const name = csvName(path);
    if (!CSV_NAMES.includes(name)) return;
    if (found.has(name)) throw new Error(SEVERAL_PEOPLE);
    const owner = path.match(/(?:^|\/)data_(.+?)_\d+\/[^/]*$/)?.[1];
    found.set(name, owner ? { name, text, owner } : { name, text });
  };
  let total = 0;
  for (const upload of uploads) {
    total += upload.size;
    if (total > MAX_UPLOAD_BYTES) throw new Error("Upload is too large");
    const bytes = new Uint8Array(await upload.arrayBuffer());
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
      for (const entry of await unzip(bytes, (path) =>
        CSV_NAMES.includes(csvName(path)),
      ))
        add(entry.name, entry.text);
    } else add(upload.name, utf8(bytes));
  }
  if (!found.has("weight.csv")) throw new Error("The export has no weight.csv");
  return CSV_NAMES.filter((n) => found.has(n)).map((n) => found.get(n)!);
}

function utf8(bytes: Uint8Array): string {
  if (bytes.length > MAX_CSV_BYTES) throw new Error("A CSV file is too large");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** A minimal ZIP reader for the entries `wanted` selects: stored or deflated,
 * no encryption, no ZIP64. Inflating uses the platform's DecompressionStream,
 * so it works in Node and in Workers. */
async function unzip(bytes: Uint8Array, wanted: (path: string) => boolean) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--)
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new Error("Not a readable ZIP file");
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  if (count === 0xffff || offset === 0xffffffff)
    throw new Error("Not a readable ZIP file");
  const entries: ExportFile[] = [];
  const seen = new Set<string>();
  for (let n = 0; n < count; n++) {
    if (
      offset + 46 > bytes.length ||
      view.getUint32(offset, true) !== 0x02014b50
    )
      throw new Error("Not a readable ZIP file");
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const skip =
      nameLength +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true);
    const local = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + nameLength),
    );
    offset += 46 + skip;
    if (name.endsWith("/") || !wanted(name)) continue;
    // Refuse a second copy before inflating it, so a crafted archive cannot
    // unpack many large files.
    if (seen.has(csvName(name))) throw new Error(SEVERAL_PEOPLE);
    seen.add(csvName(name));
    if (flags & 1) throw new Error("Encrypted ZIP files are not supported");
    if (size > MAX_CSV_BYTES) throw new Error("A CSV file is too large");
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50)
      throw new Error("Not a readable ZIP file");
    const start =
      local +
      30 +
      view.getUint16(local + 26, true) +
      view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + compressed);
    if (data.length !== compressed) throw new Error("Not a readable ZIP file");
    let content: Uint8Array;
    if (method === 0) content = data;
    else if (method === 8) content = await inflate(data);
    else throw new Error("Unsupported ZIP compression");
    if (content.length !== size) throw new Error("Not a readable ZIP file");
    entries.push({ name, text: utf8(content) });
  }
  return entries;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const reader = new Blob([data.slice()])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    // Stop early instead of trusting the size the archive claims.
    if (length > MAX_CSV_BYTES) {
      await reader.cancel();
      throw new Error("A CSV file is too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

type Existing = {
  meastime: number;
  attribution: string;
  weight_value: number | null;
  weight_unit: number | null;
  measures_json: string;
};

/** Split the groups into new ones and ones the person already has: an
 * existing reading within DUPLICATE_SECONDS with the same weight (or, without
 * a weight, holding the same values), or an earlier import at that second. */
export async function planImport(
  db: D1Database,
  userId: number,
  groups: Group[],
) {
  if (!groups.length) return { fresh: [] as Group[], duplicates: 0 };
  const first = groups[0].meastime - DUPLICATE_SECONDS;
  const last = groups[groups.length - 1].meastime + DUPLICATE_SECONDS;
  const { results } = await db
    .prepare(
      "SELECT meastime,attribution,weight_value,weight_unit,measures_json FROM readings WHERE user_id=? AND meastime BETWEEN ? AND ? ORDER BY meastime",
    )
    .bind(userId, first, last)
    .all<Existing>();
  const kg = (value: number | null, unit: number | null) =>
    value === null || unit === null ? null : metricValue(value, unit);
  const same = (a: Measure, b: Measure) =>
    metricValue(a.value, a.unit) === metricValue(b.value, b.unit);
  const fresh: Group[] = [];
  let duplicates = 0;
  for (const group of groups) {
    const weight = group.measures.find((m) => m.type === 1);
    const known = results.some((row) => {
      // An earlier import holds this second; its values are kept as they are.
      if (row.attribution === "import" && row.meastime === group.meastime)
        return true;
      if (Math.abs(row.meastime - group.meastime) > DUPLICATE_SECONDS)
        return false;
      if (weight)
        return (
          kg(row.weight_value, row.weight_unit) ===
          metricValue(weight.value, weight.unit)
        );
      const stored: Measure[] = JSON.parse(row.measures_json);
      return group.measures.every((m) =>
        stored.some((s) => s.type === m.type && same(s, m)),
      );
    });
    if (known) duplicates++;
    else fresh.push(group);
  }
  return { fresh, duplicates };
}

/** Stable per person and second: importing the same export again or a
 * longer one later adds only what is missing. */
async function importHash(userId: number, meastime: number): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`withings-history:v1:${userId}:${meastime}`),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** Insert statements for new groups. `synced` means the history counts as
 * already in Apple Health (the Withings app usually sent it there), so the
 * Shortcut must not send it again. Each reading then also gets Health receipts,
 * to run after the inserts. */
export async function importStatements(
  db: D1Database,
  userId: number,
  scaleId: number,
  groups: Group[],
  synced: boolean,
): Promise<{
  inserts: D1PreparedStatement[];
  receipts: D1PreparedStatement[];
}> {
  const now = Math.floor(Date.now() / 1000);
  const inserts: D1PreparedStatement[] = [];
  const receipts: D1PreparedStatement[] = [];
  for (const group of groups) {
    const weight = group.measures.find((m) => m.type === 1);
    const row = {
      meastime: group.meastime,
      weight_value: weight?.value ?? null,
      weight_unit: weight?.unit ?? null,
      measures_json: JSON.stringify(group.measures),
      group_json: JSON.stringify(group),
    };
    validateStoredMetrics(row);
    const hash = await importHash(userId, group.meastime);
    inserts.push(
      db
        .prepare(
          `INSERT INTO readings(scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,time_quality,
          weight_value,weight_unit,measures_json,group_json,payload_hash,first_received_at,last_received_at)
          VALUES(?,?,'import','[]',0,?,'trusted',?,?,?,?,?,?,?) ON CONFLICT(payload_hash) DO NOTHING`,
        )
        .bind(
          scaleId,
          userId,
          row.meastime,
          row.weight_value,
          row.weight_unit,
          row.measures_json,
          row.group_json,
          hash,
          now,
          now,
        ),
    );
    // A receipt marks one metric of a reading as already in Apple Health,
    // so list every metric this reading could offer.
    // BMI needs a height: 100 cm is a stand-in to get BMI listed even if
    // the person has none yet. Otherwise, setting a height later would
    // send the BMI of the whole history. Only the metric names are used,
    // never the values.
    const metrics = synced ? Object.keys(healthSyncValues(row, 100)) : [];
    if (metrics.length)
      receipts.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO health_sync_receipts(user_id,reading_id,metric,synced_at) SELECT r.user_id,r.id,m.value,? FROM readings r, json_each(?) m WHERE r.payload_hash=? AND r.user_id=?",
          )
          .bind(now, JSON.stringify(metrics), hash, userId),
      );
  }
  return { inserts, receipts };
}

export type StagedImport = {
  session: string;
  userId: number;
  scaleId: number;
  synced: boolean;
  zone: string;
  groups: Group[];
};

/** Keep a reviewed import for 15 minutes, tied to the browser session that
 * uploaded it, in the staging table backup restores use. */
export async function stageImport(
  db: D1Database,
  staged: StagedImport,
): Promise<string> {
  const id = crypto.randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 900;
  const { groups, ...meta } = staged;
  const statements = [
    db
      .prepare("DELETE FROM backup_staging_rows WHERE expires_at<?")
      .bind(Math.floor(Date.now() / 1000)),
    db
      .prepare(
        "INSERT INTO backup_staging_rows(import_id,section,row_number,row_json,expires_at) VALUES(?,'__withings__',0,?,?)",
      )
      .bind(id, JSON.stringify(meta), expires),
  ];
  for (let i = 0; i < groups.length; i += 100)
    statements.push(
      db
        .prepare(
          "INSERT INTO backup_staging_rows(import_id,section,row_number,row_json,expires_at) SELECT ?,'withings',CAST(key AS INTEGER)+?,value,? FROM json_each(?)",
        )
        .bind(id, i, expires, JSON.stringify(groups.slice(i, i + 100))),
    );
  await db.batch(statements);
  return id;
}

/** The staged import, if it is still there and this session made it. */
export async function stagedImport(
  db: D1Database,
  id: string,
  session: string,
): Promise<StagedImport> {
  const meta = await db
    .prepare(
      "SELECT row_json FROM backup_staging_rows WHERE import_id=? AND section='__withings__' AND expires_at>?",
    )
    .bind(id, Math.floor(Date.now() / 1000))
    .first<{ row_json: string }>();
  const parsed = meta
    ? (JSON.parse(meta.row_json) as Omit<StagedImport, "groups">)
    : null;
  if (!parsed || parsed.session !== session)
    throw new Error("The import preview has expired; upload the export again");
  const { results } = await db
    .prepare(
      "SELECT row_json FROM backup_staging_rows WHERE import_id=? AND section='withings' ORDER BY row_number",
    )
    .bind(id)
    .all<{ row_json: string }>();
  return {
    ...parsed,
    groups: results.map((row) => JSON.parse(row.row_json) as Group),
  };
}

/** Remove a staged import once it is written; a retry after a failure
 * finds it still there and skips what was already imported. */
export async function dropStagedImport(db: D1Database, id: string) {
  await db
    .prepare("DELETE FROM backup_staging_rows WHERE import_id=?")
    .bind(id)
    .run();
}
