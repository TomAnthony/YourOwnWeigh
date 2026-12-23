/** Small server-rendered views shared by the Worker and local Node entrypoint. */
import { scaleModel } from "./models.ts";
import {
  METRICS,
  hasValue,
  healthSyncValues,
  storedMeasures,
  type Metric,
} from "./metrics.ts";
import { readingCandidateIds } from "./recognition.ts";
import { screenName, type ScreenChoice } from "./screens.ts";
import { cmToFeet, kgToPounds, kgToStone } from "./units.ts";
import { WEB_APP_VERSION } from "./version.ts";
import {
  LOCALES,
  translateMessage,
  translator,
  type Language,
  type MessageKey,
  type Translate,
} from "./i18n.ts";
type Row = Record<string, any>;
export const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );
const e = escapeHtml;
const n = (value: unknown) => Number(value ?? 0);
export const hidden = (csrf: string) =>
  `<input type="hidden" name="_csrf" value="${e(csrf)}">`;
/** app.js fills in every zone and preselects the browser's own. */
export function timeZoneSelect(name: string, value = "", id = ""): string {
  return `<select name="${e(name)}"${id ? ` id="${e(id)}"` : ""} data-timezone-select data-selected-zone="${e(value)}"><option value="${e(value || "UTC")}">${e(value || "UTC")}</option></select>`;
}
const option = (value: string | number, label: string, selected: unknown) =>
  `<option value="${e(value)}"${String(value) === String(selected) ? " selected" : ""}>${e(label)}</option>`;
export const timeLabel = (
  value: unknown,
  language: Language = "en",
): string => {
  const date = new Date(n(value) * 1000);
  return Number.isFinite(date.valueOf()) && n(value) > 0
    ? e(
        new Intl.DateTimeFormat(LOCALES[language], {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(date),
      )
    : e(translator(language)("time.unknown"));
};
/** Battery percentage at or below which a scale is shown as needing attention. */
export const LOW_BATTERY = 20;
const SCALE_ICON =
  '<svg class="icon-scale" viewBox="0 0 16 16" aria-hidden="true"><rect x=".75" y=".75" width="14.5" height="14.5" rx="3.5" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="5" y="3.5" width="6" height="3" rx="1" fill="currentColor"/></svg>';
function batteryIcon(level: number): string {
  const fill = Math.max(2, (14 * level) / 100).toFixed(1);
  return `<svg class="icon-battery" viewBox="0 0 24 12" aria-hidden="true"><rect x=".75" y=".75" width="18.5" height="10.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="21" y="3.5" width="2.5" height="5" rx="1" fill="currentColor"/><rect x="3" y="3" width="${fill}" height="6" rx="1" fill="currentColor"/></svg>`;
}
/** Stored battery level of a scale row, or null when never reported. */
export function batteryOf(scale: Row): number | null {
  const level = scale.battery_level;
  return typeof level === "number" && level >= 0 && level <= 100 ? level : null;
}
/** What to do about a low battery, worded for the model's power source. */
export function batteryAction(
  model: unknown,
  language: Language = "en",
): string {
  return translator(language)(
    scaleModel(String(model ?? ""))?.rechargeable
      ? "battery.chargeSoon"
      : "battery.replace",
  );
}
/** Dashboard row: one badge per scale that has reported a battery level. */
/** Scale names only tell scales apart, so pages show them when there are several. */
export function severalScales(count: number): boolean {
  return count > 1;
}
export function scaleBatteries(
  scales: Row[],
  language: Language = "en",
  named = severalScales(scales.length),
): string {
  const t = translator(language);
  const badges = scales
    .map((s) => {
      const level = batteryOf(s);
      if (level === null) return "";
      const low = level <= LOW_BATTERY;
      return `<span class="badge scale-battery${low ? " warn" : ""}" title="${e(t("battery.reportedTitle", { time: timeLabel(s.last_session_at, language) }))}">${SCALE_ICON}${named ? `<span>${e(s.label)}</span>` : ""}${batteryIcon(level)}<span>${level} %</span>${low ? `<span>· ${e(batteryAction(s.model, language))}</span>` : ""}</span>`;
    })
    .join("");
  return badges ? `<div class="scale-batteries">${badges}</div>` : "";
}
const decimal = (value: number, digits: number, language: Language) =>
  new Intl.NumberFormat(LOCALES[language], {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  }).format(value);
/** Translated name of a metric. */
export const metricName = (metric: Metric, t: Translate = translator("en")) =>
  t(`metric.${metric.key}` as MessageKey);
const UNIT_KEYS: Partial<Record<Metric["unit"], MessageKey>> = {
  years: "unit.years",
  "kcal/day": "unit.kcalPerDay",
};
/** Translated unit of a metric; symbols such as kg, % or bpm stay as they are. */
export const metricUnit = (metric: Metric, t: Translate = translator("en")) => {
  const key = UNIT_KEYS[metric.unit];
  return key ? t(key) : metric.unit;
};
export function weightLabel(
  row: Row,
  unit: string,
  language: Language = "en",
): string {
  if (row.weight_value == null || row.weight_unit == null) return "—";
  const kg = n(row.weight_value) * 10 ** n(row.weight_unit);
  if (unit === "lb") return `${decimal(kgToPounds(kg), 1, language)} lb`;
  if (unit === "st") {
    const { stone, pounds } = kgToStone(kg);
    return `${stone} st ${decimal(pounds, 1, language)} lb`;
  }
  return `${decimal(kg, 2, language)} kg`;
}
/** The Units setting (kg, lb or st) also decides how heights are shown. */
const metricHeights = (unit: string) => unit !== "lb" && unit !== "st";
export function heightLabel(cm: unknown, unit: string): string {
  if (metricHeights(unit)) return `${Math.round(n(cm))} cm`;
  const { feet, inches } = cmToFeet(n(cm));
  return `${feet}′${inches}″`;
}
function metricPicker(
  metrics: Metric[],
  selected: number,
  name = "metric",
  selections: Record<string, number> = {},
  t: Translate = translator("en"),
): string {
  if (metrics.length < 2) return "";
  const preserved = Object.entries(selections)
    .filter(([key]) => key !== name)
    .map(
      ([key, value]) =>
        `<input type="hidden" name="${e(key)}" value="${e(value)}">`,
    )
    .join("");
  return `<form method="get" class="metric-picker">${preserved}<label>${e(t("metric.picker"))}<select name="${e(name)}" data-submit-on-change>${metrics.map((m) => option(m.type, metricName(m, t), selected)).join("")}</select></label><button class="secondary" type="submit">${e(t("metric.show"))}</button></form>`;
}
function metricLabel(
  row: Row,
  type: number,
  unit: string,
  language: Language = "en",
): string {
  const t = translator(language);
  if (type === 1) return weightLabel(row, unit, language);
  const matches = storedMeasures(row).filter(
    (m) => m.type === type && hasValue(m),
  );
  if (!matches.length) return "—";
  const metric = METRICS.find((v) => v.type === type)!;
  return matches
    .map((m) => {
      const value =
        metric.unit === "kg"
          ? weightLabel(
              { weight_value: m.value, weight_unit: m.unit },
              unit,
              language,
            )
          : `${new Intl.NumberFormat(LOCALES[language], { maximumFractionDigits: 2 }).format(m.value * 10 ** m.unit)}${metric.unit === "index" ? "" : ` ${e(metricUnit(metric, t))}`}`;
      return matches.length > 1
        ? `${value} (${e(t("reading.position", { position: m.position ?? t("reading.positionUnspecified") }))})`
        : value;
    })
    .join("; ");
}
function metricTitle(type: number, t: Translate = translator("en")): string {
  return metricName(METRICS.find((m) => m.type === type) ?? METRICS[0], t);
}
export function layout(
  title: string,
  body: string,
  csrf: string,
  account: { username: string; role: string } | null,
  notice = "",
  active = "",
  language: Language = "en",
): string {
  const t = translator(language);
  const loggedIn = account !== null;
  const links = [
    ["/", t("nav.dashboard")],
    ["/readings", t("nav.readings")],
    ...(account?.role === "admin"
      ? [
          ["/scales", t("nav.scales")],
          ["/users", t("nav.users")],
        ]
      : []),
    ["/sync", t("nav.sync")],
    ...(account?.role === "admin"
      ? [
          ["/firmware", t("nav.firmware")],
          ["/admin", t("nav.admin")],
        ]
      : []),
    ["/account", t("nav.account")],
  ];
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${e(title)} · YourOwnWeigh</title><link rel="icon" href="/favicon.png" type="image/png">
    <meta name="csrf-token" content="${e(csrf)}"><link rel="stylesheet" href="/app.css?v=${WEB_APP_VERSION}"><script src="/app.js?v=${WEB_APP_VERSION}" defer></script></head><body>
    <nav><a class="brand" href="/" aria-label="YourOwnWeigh"><img src="/favicon.png" width="36" height="36" alt=""><strong>YOW</strong></a>${
      loggedIn
        ? links
            .map(
              ([url, label]) =>
                `<a href="${url}"${active === url ? ' aria-current="page"' : ""}>${e(label)}</a>`,
            )
            .join("") +
          `<form action="/logout" method="post">${hidden(csrf)}<button>${e(t("nav.signOut"))}</button></form>`
        : ""
    }</nav>
    ${notice ? `<p class="flash" role="status">${e(translateMessage(notice, language))}</p>` : ""}<main>${body}</main><footer class="site-footer"><span>YourOwnWeigh · Web App v${e(WEB_APP_VERSION)}</span><a href="https://github.com/yourownweigh/YourOwnWeigh" target="_blank" rel="noopener noreferrer">GitHub</a></footer></body></html>`;
}
export function setupPage(
  csrf: string,
  bootstrapRequired = false,
  unlocked = false,
  t: Translate = translator("en"),
): string {
  const T = (key: MessageKey) => e(t(key));
  if (bootstrapRequired && !unlocked)
    return `<section><h1>${T("setup.welcome")}</h1><p>${T("setup.tokenIntro")}</p><form method="post">${hidden(csrf)}<input type="hidden" name="step" value="bootstrap"><label>${T("setup.token")}<input name="bootstrap_token" type="password" required autocomplete="off"></label><button>${T("common.continue")}</button></form></section>`;
  return `<section><h1>${T("setup.passwordTitle")}</h1><p>${T("setup.passwordIntro")}</p><form method="post">${hidden(csrf)}<input type="hidden" name="step" value="password"><label>${T("auth.username")}<input name="username" value="admin" maxlength="64" required autocomplete="username"></label><label>${T("auth.adminPassword")}<input name="password" type="password" minlength="8" required autocomplete="new-password"></label><label>${T("setup.confirmAdmin")}<input name="confirm" type="password" minlength="8" required autocomplete="new-password"></label>
    <label><input type="checkbox" name="separate_sync" value="1" data-toggle="setup-sync-fields"> ${T("sync.alternativePassword")}</label><div id="setup-sync-fields" hidden><label>${T("setup.syncPassword")}<input name="sync_password" type="password" minlength="8" autocomplete="new-password"></label><label>${T("setup.syncConfirm")}<input name="sync_confirm" type="password" minlength="8" autocomplete="new-password"></label></div><button>${T("setup.create")}</button></form></section>`;
}
export function loginPage(
  csrf: string,
  t: Translate = translator("en"),
  oidc?: { name: string; passwordUsers: boolean },
): string {
  // The provider button sits below the password form.
  const provider = oidc
    ? `<p><a class="button secondary" href="/login/oidc">${e(t("auth.signInWith", { name: oidc.name }))}</a></p>`
    : "";
  return `<section><h1>${e(t("auth.signIn"))}</h1><form method="post">${hidden(csrf)}<label>${e(t("auth.username"))}<input name="username" required autocomplete="username"></label><label>${e(t("auth.password"))}<input name="password" type="password" required autocomplete="current-password"></label><button>${e(t("auth.signIn"))}</button></form>${provider}</section>`;
}
function readingTime(row: Row, language: Language = "en"): string {
  const trusted = row.time_quality === "trusted";
  return `${timeLabel(trusted ? row.meastime : row.first_received_at, language)}${trusted ? "" : `<span class="hint">${e(translator(language)("reading.receivedTime"))}</span>`}`;
}
/** One line per health-sync metric the reading holds (weight, BMI, body fat,
 * fat-free mass), each acknowledged with its time or not acknowledged. */
function healthSyncStatus(row: Row, language: Language = "en"): string {
  const t = translator(language);
  if (!row.user_id || row.weight_value == null)
    return '<span class="muted">—</span>';
  let receipts: Record<string, unknown> = {};
  try {
    receipts = JSON.parse(row.health_sync_receipts ?? "{}") ?? {};
  } catch {
    /* Treat unreadable receipts as none. */
  }
  return Object.keys(healthSyncValues(row, row.user_height_cm))
    .map((key) => {
      const label = e(t(`metric.${key}` as MessageKey));
      const acknowledgedAt = Number(receipts[key]);
      return Number.isFinite(acknowledgedAt) && acknowledgedAt > 0
        ? `<div>${label}: <span class="badge">${e(t("health.acknowledged"))}</span><time class="hint" datetime="${new Date(acknowledgedAt * 1000).toISOString()}">${timeLabel(acknowledgedAt, language)}</time></div>`
        : `<div>${label}: <span class="muted">${e(t("health.notAcknowledged"))}</span></div>`;
    })
    .join("");
}
/** Translated attribution status; unknown values are shown as stored. */
function attributionLabel(value: unknown, t: Translate): string {
  const key = `attribution.${String(value)}` as MessageKey;
  const text = t(key);
  return text === key ? String(value ?? "") : text;
}
export function dashboardPage(
  cards: Array<{
    user: Row;
    readings: Row[];
    metrics?: Metric[];
    metric?: number;
  }>,
  unit: string,
  scales: Row[] = [],
  language: Language = "en",
  showScale = severalScales(scales.length),
  isAdmin = true,
): string {
  const t = translator(language);
  const selections = Object.fromEntries(
    cards.map(({ user, metric = 1 }) => [`metric_${user.id}`, metric]),
  );
  return `<section class="page-heading"><div><h1>${e(t("nav.dashboard"))}</h1></div><a class="button secondary" href="/readings">${e(t("dashboard.viewAllReadings"))}</a></section>
  ${scaleBatteries(scales, language, showScale)}${
    cards.length
      ? `<div class="cards">${cards
          .map(
            ({
              user,
              readings,
              metrics = [METRICS[0]],
              metric = 1,
            }) => `<section class="card"><div class="section-heading"><div>
    <h2><a href="/users/${e(user.id)}/readings">${e(user.name)}</a></h2></div><a href="/users/${e(user.id)}/readings">${e(t("dashboard.allReadings"))}</a></div>
    ${metricPicker(metrics, metric, `metric_${user.id}`, selections, t)}
    ${
      readings.length
        ? `<p class="metric">${metricLabel(readings[0], metric, unit, language)}</p><div class="wide"><table><thead><tr><th>${e(t("dashboard.when"))}</th><th>${e(metricTitle(metric, t))}</th>${showScale ? `<th>${e(t("dashboard.scale"))}</th>` : ""}</tr></thead><tbody>
    ${readings.map((r) => `<tr data-reading-id="${e(r.id)}"><td>${readingTime(r, language)}</td><td>${metricLabel(r, metric, unit, language)}</td>${showScale ? `<td>${e(r.scale_label)}</td>` : ""}</tr>`).join("")}</tbody></table></div>`
        : `<p class="empty">${e(t("dashboard.noReadings"))}</p>`
    }</section>`,
          )
          .join("")}</div>`
      : isAdmin
        ? `<section><p class="empty">${e(t("dashboard.noUsers"))}</p><a class="button" href="/firmware">${e(t("dashboard.addFirstScale"))}</a></section>`
        : `<section><p class="empty">${e(t("account.noPeople"))}</p></section>`
  }`;
}
/** Scale user IDs of a reading that no local user has yet, retired users
 * included; a local user is picked with "Assign To" instead. */
function unnamedIds(reading: Row, users: Row[]): number[] {
  return readingCandidateIds(reading.candidate_ids).filter(
    (id) => !users.some((user) => user.id === id),
  );
}
function readingWeightKg(reading: Row): string {
  if (reading.weight_value == null || reading.weight_unit == null) return "";
  const kg = n(reading.weight_value) * 10 ** n(reading.weight_unit);
  return Number.isFinite(kg) ? String(Number(kg.toFixed(3))) : "";
}
function nameScaleUserDialog(
  reading: Row,
  ids: number[],
  csrf: string,
  t: Translate,
  unit = "kg",
): string {
  const T = (key: MessageKey) => e(t(key));
  return `<dialog id="name-scale-user-${e(reading.id)}"><button type="button" class="dialog-close" data-close-dialog>×</button><h2>${T("readings.nameScaleUser")}</h2>
    <p>${T("readings.nameScaleUserIntro")} <code>${e(ids.join(", "))}</code></p>
    <form action="/readings/${e(reading.id)}/name-scale-user" method="post">${hidden(csrf)}
      ${ids.length > 1 ? `<label>${T("readings.scaleId")}<select name="candidate_id">${ids.map((id) => option(id, String(id), "")).join("")}</select></label>` : `<input type="hidden" name="candidate_id" value="${e(ids[0])}">`}
      ${personFields({ reference_weight_kg: readingWeightKg(reading) }, t, unit)}
      <div class="dialog-actions"><button>${T("readings.saveAndAssign")}</button><button class="secondary" type="button" data-close-dialog>${T("common.cancel")}</button></div>
    </form></dialog>`;
}
export function readingsPage(
  readings: Row[],
  users: Row[],
  unit: string,
  csrf: string,
  metrics: Metric[] = [METRICS[0]],
  metric = 1,
  language: Language = "en",
  showScale = true,
  canDelete = true,
  visiblePeople = users.length,
): string {
  const t = translator(language);
  const T = (key: MessageKey) => e(t(key));
  // `users` holds retired people too, so their IDs are not offered for naming;
  // only active people can be picked for "Assign To".
  const active = users.filter((u) => u.active !== 0);
  // With a single visible person the column says nothing, unless readings still need an owner.
  // Retired people count too: their readings still show up here.
  const showUser = visiblePeople > 1 || readings.some((r) => !r.user_id);
  return `<section><h1>${T("nav.readings")}</h1>${metricPicker(metrics, metric, "metric", {}, t)}
    ${
      readings.length
        ? `<div class="wide"><table><thead><tr><th>${T("dashboard.when")}</th><th>${e(metricTitle(metric, t))}</th>${showUser ? `<th>${T("readings.user")}</th>` : ""}${showScale ? `<th>${T("dashboard.scale")}</th>` : ""}<th>${T("readings.scaleId")}</th>${metric === 1 ? `<th>${T("readings.healthSync")}</th>` : ""}<th>${T("readings.actions")}</th></tr></thead><tbody>
    ${readings
      .map((r) => {
        const ids = readingCandidateIds(r.candidate_ids);
        const unnamed = unnamedIds(r, users);
        return `<tr data-reading-id="${e(r.id)}"><td>${readingTime(r, language)}</td><td>${metricLabel(r, metric, unit, language)}</td>${showUser ? `<td>${r.user_id ? `<a href="/users/${e(r.user_id)}/readings">${e(r.user_name)}</a>` : `<span class="badge warn">${T("readings.unassigned")}</span>`}</td>` : ""}${showScale ? `<td>${e(r.scale_label)}</td>` : ""}<td>${ids.length ? ids.map((id) => `<code>${e(id)}</code>`).join(", ") : "—"}</td>${metric === 1 ? `<td>${healthSyncStatus(r, language)}</td>` : ""}<td>${
          r.user_id
            ? "—"
            : `<div class="actions">${
                canDelete && unnamed.length
                  ? `<button type="button" class="secondary" data-open-dialog="name-scale-user-${e(r.id)}">${T("readings.nameScaleUser")}</button>`
                  : ""
              }${active.length ? `<form class="inline-form" action="/readings/${e(r.id)}/assign" method="post">${hidden(csrf)}<label class="hint">${T("readings.assignTo")}</label><select name="user_id" required><option value="">${T("readings.chooseUser")}</option>${active.map((u) => option(u.id, u.name, "")).join("")}</select><button>${T("readings.assign")}</button></form>` : ""}
      ${canDelete ? `<form action="/readings/${e(r.id)}/delete" method="post" data-confirm="${T("readings.confirmDelete")}">${hidden(csrf)}<button class="danger">${T("common.delete")}</button></form>` : ""}</div>`
        }</td></tr>`;
      })
      .join("")}
    </tbody></table></div>`
        : `<p class="empty">${T("dashboard.noReadings")}</p>`
    }
    ${readings
      .filter((r) => canDelete && !r.user_id && unnamedIds(r, users).length)
      .map((r) => nameScaleUserDialog(r, unnamedIds(r, users), csrf, t, unit))
      .join("")}</section>`;
}
export function userReadingsPage(
  user: Row,
  readings: Row[],
  unit: string,
  metrics: Metric[] = [METRICS[0]],
  metric = 1,
  language: Language = "en",
  showScale = true,
  historyImport?: { csrf: string; scales: Row[]; healthSync: boolean },
): string {
  const t = translator(language);
  const T = (key: MessageKey) => e(t(key));
  const title = e(t("userReadings.title", { name: String(user.name ?? "") }));
  const importing = historyImport?.scales.length ? historyImport : null;
  return `<section><a href="/">${T("userReadings.back")}</a>${
    importing
      ? `<div class="page-heading"><h1>${title}</h1><div class="actions"><button type="button" class="secondary" data-open-dialog="history-import-dialog">${T("import.button")}</button></div></div>${historyImportDialog(user, importing, t)}`
      : `<h1>${title}</h1>`
  }${metricPicker(metrics, metric, "metric", {}, t)}
    ${
      readings.length
        ? `<div class="wide"><table><thead><tr><th>${T("dashboard.when")}</th><th>${e(metricTitle(metric, t))}</th>${showScale ? `<th>${T("dashboard.scale")}</th>` : ""}<th>${T("userReadings.attribution")}</th>${metric === 1 ? `<th>${T("readings.healthSync")}</th>` : ""}</tr></thead><tbody>${readings
            .map(
              (r) =>
                `<tr><td>${readingTime(r, language)}</td><td>${metricLabel(r, metric, unit, language)}</td>${showScale ? `<td>${e(r.scale_label)}</td>` : ""}<td>${e(attributionLabel(r.attribution, t))}</td>${metric === 1 ? `<td>${healthSyncStatus(r, language)}</td>` : ""}</tr>`,
            )
            .join("")}</tbody></table></div>`
        : `<p class="empty">${T("userReadings.none")}</p>`
    }</section>`;
}
/** Upload a Withings data export for one person; the next page previews it. */
function historyImportDialog(
  user: Row,
  {
    csrf,
    scales,
    healthSync,
  }: { csrf: string; scales: Row[]; healthSync: boolean },
  t: Translate,
): string {
  const T = (key: MessageKey) => e(t(key));
  return `<dialog id="history-import-dialog"><button type="button" class="dialog-close" data-close-dialog>×</button><h2>${T("import.title")}</h2><p>${T("import.intro")}</p>
    <form action="/users/${e(user.id)}/import" method="post" enctype="multipart/form-data">${hidden(csrf)}
    <label>${T("import.files")}<input type="file" name="files" accept=".zip,.csv" multiple required></label>
    <label>${T("import.zone")}${timeZoneSelect("zone")}</label><p class="hint">${T("import.zoneHint")}</p>
    ${scales.length > 1 ? `<label>${T("dashboard.scale")}<select name="scale_id" required><option value="">${T("users.chooseScale")}</option>${scales.map((s) => option(s.id, String(s.label), "")).join("")}</select></label>` : ""}
    ${healthSync ? `<label><input type="checkbox" name="health_sync" value="1"> ${T("import.healthSync")}</label><p class="hint">${T("import.healthSyncHint")}</p>` : ""}
    <button>${T("import.preview")}</button></form></dialog>`;
}
/** What a Withings export would add, before anything is written. */
export function historyImportReview(r: {
  user: Row;
  csrf: string;
  importId: string | null;
  otherOwner: string | null;
  fresh: Array<{ meastime: number; measures: Array<{ type: number }> }>;
  duplicates: number;
  pressureRows: number;
  notes: Array<{ source: string; reason: string }>;
  zone: string;
  scale: string | null;
  synced: boolean;
  language: Language;
}): string {
  const t = translator(r.language);
  const T = (key: MessageKey) => e(t(key));
  const back = `/users/${e(r.user.id)}/readings`;
  const weighIns = r.fresh.filter((g) =>
    g.measures.some((m) => m.type === 1),
  ).length;
  const row = (label: string, value: string) =>
    `<dt>${e(label)}</dt><dd>${value}</dd>`;
  const shown = r.notes.slice(0, 20);
  const warning = r.otherOwner
    ? `<p class="notice" role="alert">${e(t("import.otherPerson", { owner: r.otherOwner, name: String(r.user.name ?? ""), short: String(r.user.short_name ?? "") }))}</p>`
    : "";
  return `<section><h1>${e(t("import.reviewTitle", { name: String(r.user.name ?? "") }))}</h1>${warning}<dl>${
    row(t("import.weighIns"), String(weighIns)) +
    row(t("import.withoutWeight"), String(r.fresh.length - weighIns)) +
    row(t("import.duplicates"), String(r.duplicates)) +
    row(t("import.pressure"), String(r.pressureRows)) +
    (r.fresh.length
      ? row(
          t("import.period"),
          `${timeLabel(r.fresh[0].meastime, r.language)} – ${timeLabel(r.fresh[r.fresh.length - 1].meastime, r.language)}`,
        )
      : "") +
    row(t("import.zone"), e(r.zone)) +
    (r.scale ? row(t("dashboard.scale"), e(r.scale)) : "") +
    (r.fresh.length && weighIns
      ? row(
          "Apple Health",
          T(r.synced ? "import.healthSkipped" : "import.healthSent"),
        )
      : "")
  }</dl>${
    shown.length
      ? `<h2>${T("import.notes")}</h2><ul>${shown.map((n) => `<li>${e(n.source)}: ${e(translateMessage(n.reason, r.language))}</li>`).join("")}</ul>${r.notes.length > shown.length ? `<p class="hint">${e(t("import.moreNotes", { count: String(r.notes.length - shown.length) }))}</p>` : ""}`
      : ""
  }${
    r.importId
      ? `<form action="/users/${e(r.user.id)}/import/confirm" method="post">${hidden(r.csrf)}<input type="hidden" name="import_id" value="${e(r.importId)}"><div class="dialog-actions"><button>${T("import.confirm")}</button><a href="${back}">${T("common.cancel")}</a></div></form>`
      : `<p>${T("import.nothingNew")}</p><a href="${back}">${T("import.backToReadings")}</a>`
  }</section>`;
}
/** Height in the chosen unit. Feet and inches are rounded, so the form also
 * carries the stored centimetres: saving it unchanged must not move the height. */
function heightField(user: Row | null, unit: string, t: Translate): string {
  const T = (key: MessageKey) => e(t(key));
  const stored = user?.height_cm;
  if (metricHeights(unit))
    return `<label>${T("users.heightCm")}<input name="height_cm" type="number" step="1" min="80" max="250" value="${e(stored)}" required></label>`;
  const known = stored != null;
  const { feet, inches } = cmToFeet(n(stored));
  return `<label>${T("users.height")}<span class="field-pair"><input name="height_ft" type="number" step="1" min="2" max="8" value="${known ? feet : ""}" aria-label="${T("users.feet")}" required>′<input name="height_in" type="number" step="1" min="0" max="11" value="${known ? inches : ""}" aria-label="${T("users.inches")}" required>″</span></label><input type="hidden" name="height_stored_cm" value="${e(stored)}">`;
}
/** Recognition weight in the chosen unit. Pounds are rounded, so the form also
 * carries the stored kilograms: saving it unchanged must not move the weight. */
function weightField(user: Row | null, unit: string, t: Translate): string {
  const T = (key: MessageKey) => e(t(key));
  const label = T("users.recognitionWeight");
  const title = T("users.recognitionHint");
  const stored = user?.reference_weight_kg;
  if (unit !== "lb" && unit !== "st")
    return `<label>${label} (kg)<input name="reference_weight_kg" type="number" step="any" min="2" max="500" value="${e(stored)}" title="${title}" required></label>`;
  const known = stored != null && stored !== "";
  const original = `<input type="hidden" name="reference_weight_stored_kg" value="${e(stored)}">`;
  if (unit === "lb")
    return `<label>${label} (lb)<input name="reference_weight_lb" type="number" step="0.1" min="4.4" max="1102.3" value="${known ? kgToPounds(n(stored)).toFixed(1) : ""}" title="${title}" required></label>${original}`;
  const { stone, pounds } = kgToStone(n(stored));
  return `<label>${label}<span class="field-pair"><input name="reference_weight_st" type="number" step="1" min="0" max="78" value="${known ? stone : ""}" aria-label="${T("users.stone")}" title="${title}" required>st<input name="reference_weight_lb" type="number" step="0.1" min="0" max="13.9" value="${known ? pounds.toFixed(1) : ""}" aria-label="${T("users.pounds")}" required>lb</span></label>${original}`;
}
/** The scales in this list that use a person's body type, by name. */
const bodyTypeScales = (scales: Row[]): string =>
  scales
    .filter((s) => scaleModel(String(s.model))?.bodyTypes)
    .map((s) => String(s.label ?? ""))
    .join(", ");
/** `bodyTypeOn` names the scales that use the body type; empty hides it. */
function personFields(
  user: Row | null,
  t: Translate,
  unit = "kg",
  bodyTypeOn = "",
): string {
  const T = (key: MessageKey) => e(t(key));
  const bodyType = user?.body_type ?? "standard";
  return `<div class="device-grid"><label>${T("users.name")}<input name="name" value="${e(user?.name)}" required></label><label>${T("users.shortName")}<input name="short_name" value="${e(user?.short_name)}" maxlength="3" required></label>
    ${heightField(user, unit, t)}
    <label>${T("users.birthDate")}<input name="birth_date" type="date" value="${e(user?.birth_date)}"></label>
    <label>${T("users.approxAge")}<input name="age_years" type="number" step="any" min="1" max="120" value="${e(user?.age_years)}"></label>
    <label>${T("users.sex")}<select name="sex">${option(0, t("users.male"), user?.sex ?? 0)}${option(1, t("users.female"), user?.sex ?? 0)}</select></label>
    ${weightField(user, unit, t)}${
      bodyTypeOn
        ? `
    <label>${T("users.bodyType")}<select name="body_type">${option("standard", t("users.bodyTypeStandard"), bodyType)}${option("athlete", t("users.bodyTypeAthlete"), bodyType)}</select></label></div>
    <p class="hint">${e(t("users.bodyTypeHint", { scales: bodyTypeOn }))}</p>`
        : "</div>"
    }`;
}
/** One person's screens on one scale: reorder by dragging the handle or with
 * the arrows, show or hide by ticking the box (app.js moves the row between
 * the lists). Checked boxes submit in display order. Without JavaScript the
 * rows stay put and a save sorts them. */
function screenOrder(scale: Row, choice: ScreenChoice, t: Translate): string {
  const T = (key: MessageKey) => e(t(key));
  const box = (id: number, checked: boolean) =>
    `<label><input type="checkbox" name="screens_${e(scale.id)}" value="${id}"${checked ? " checked" : ""} autocomplete="off"> ${e(screenName(id, t))}</label>`;
  const move = (id: number, direction: "up" | "down") => {
    const label = e(
      t(direction === "up" ? "users.screensMoveUp" : "users.screensMoveDown", {
        screen: screenName(id, t),
      }),
    );
    return `<button type="button" class="text-button" data-move-screen="${direction}" title="${label}" aria-label="${label}">${direction === "up" ? "↑" : "↓"}</button>`;
  };
  const row = (id: number, checked: boolean) => {
    const drag = e(t("users.screensDrag", { screen: screenName(id, t) }));
    return `<li>${box(id, checked)}<span class="screen-moves">${move(id, "up")}${move(id, "down")}<span class="screen-drag" data-drag-screen title="${drag}" aria-hidden="true">≡</span></span></li>`;
  };
  // For a list starting with 2 the scale shows the weight, then BMI.
  const first = T(choice.fixed === 2 ? "screen.weightBmi" : "screen.weight");
  return `<details class="advanced-settings screen-order"><summary>${e(t("users.screensOn", { scale: String(scale.label ?? "") }))}</summary>
    <p>${T("users.screensIntro")}</p><input type="hidden" name="screens_scale" value="${e(scale.id)}">
    <p class="screen-heading">${T("users.screensShown")}</p>
    <ol class="screen-list"><li class="screen-fixed"><label><input type="checkbox" checked disabled> ${first}</label><span class="hint">${T("users.screensAlwaysFirst")}</span></li>${choice.shown.map((id) => row(id, true)).join("")}</ol>
    <div class="screen-more"${choice.hidden.length ? "" : " hidden"}><p class="screen-heading">${T("users.screensHidden")}</p><ul class="screen-list">${choice.hidden.map((id) => row(id, false)).join("")}</ul></div>
    ${scaleModel(scale.model)?.compositionNeedsScreen ? `<p class="notice">${T("users.screensCompositionHint")}</p>` : ""}<p class="notice">${T("users.screensHint")}</p></details>`;
}
function userFields(
  user: Row | null,
  scales: Row[],
  members: Set<number>,
  t: Translate,
  unit = "kg",
  screens?: Map<number, ScreenChoice>,
  bodyTypeOn = bodyTypeScales(scales),
): string {
  const T = (key: MessageKey) => e(t(key));
  return `${personFields(user, t, unit, bodyTypeOn)}
    ${
      severalScales(scales.length)
        ? `<fieldset><legend>${T("nav.scales")}</legend>${scales.map((s) => `<label><input type="checkbox" name="scales" value="${e(s.id)}"${members.has(s.id) ? " checked" : ""}> ${e(s.label)}</label>`).join("")}</fieldset>`
        : scales.length === 1
          ? `<label><input type="checkbox" name="scales" value="${e(scales[0].id)}"${members.has(scales[0].id) ? " checked" : ""}> ${T("users.onScale")}</label>`
          : ""
    }${scales
      .filter((s) => members.has(s.id) && screens?.has(s.id))
      .map((s) => screenOrder(s, screens!.get(s.id)!, t))
      .join("")}`;
}
/** Shown once after creating a Sync token; only its hash is stored. */
export function syncTokenPage(
  token: string,
  username: string,
  language: Language = "en",
): string {
  const t = translator(language);
  return `<section><h1>${e(t("account.syncTokenTitle"))}</h1><p>${e(t("account.syncTokenOnce"))}</p><p><code>${e(token)}</code></p><p class="hint">${e(t("account.syncTokenUse", { name: username }))}</p><a class="button" href="/account">${e(t("common.continue"))}</a></section>
`;
}
/** The signed-in account: its password and the profiles of its people. */
export function accountPage(
  account: { username: string; role: string },
  people: Row[],
  csrf: string,
  language: Language = "en",
  unit = "kg",
  hasSyncToken = false,
  hasPassword = true,
  /** The scales each person is on, one row per person and scale. */
  personScales: Row[] = [],
): string {
  const t = translator(language);
  const T = (key: MessageKey) => e(t(key));
  return `<section class="page-heading"><div><h1>${T("account.title")}</h1><p>${e(t("account.signedInAs", { name: account.username }))} · ${T(account.role === "admin" ? "account.role.admin" : "account.role.user")}</p></div></section>
    <div class="firmware-grid"><section><h2>${T("account.changeUsername")}</h2><form action="/account" method="post">${hidden(csrf)}<input type="hidden" name="purpose" value="username">
      <label>${T("auth.username")}<input name="username" value="${e(account.username)}" maxlength="64" required autocomplete="username"></label>
      <button>${T("account.changeUsername")}</button></form></section>
    ${hasPassword ? `<section><h2>${T("account.changePassword")}</h2><form action="/account" method="post">${hidden(csrf)}
      <label>${T("account.currentPassword")}<input name="current" type="password" required autocomplete="current-password"></label>
      <label>${T("account.newPassword")}<input name="new" type="password" minlength="8" required autocomplete="new-password"></label>
      <label>${T("account.confirmPassword")}<input name="confirm" type="password" minlength="8" required autocomplete="new-password"></label>
      <button>${T("account.changePassword")}</button></form></section>` : ""}
    <section><h2>${T("account.syncToken")}</h2><p>${T("account.syncTokenIntro")}</p>
      <form action="/account" method="post">${hidden(csrf)}<input type="hidden" name="purpose" value="sync_token"><button>${T(hasSyncToken ? "account.syncTokenRenew" : "account.syncTokenCreate")}</button></form>${
        hasSyncToken
          ? `<form action="/account" method="post">${hidden(csrf)}<input type="hidden" name="purpose" value="sync_token_revoke"><button class="secondary">${T("account.syncTokenRevoke")}</button></form>`
          : ""
      }</section>
    <section><h2>${T("account.people")}</h2>${
      people.length
        ? `<p class="hint">${T("account.profileHint")}</p><ul>${people.map((u) => `<li>${e(u.name)} <button type="button" class="secondary" data-open-dialog="edit-user-${e(u.id)}">${T("common.edit")}</button></li>`).join("")}</ul>`
        : `<p class="empty">${T("account.noPeople")}</p>`
    }</section></div>
    ${people.map((u) => `<dialog id="edit-user-${e(u.id)}"><button type="button" class="dialog-close" data-close-dialog>×</button><h2>${e(t("users.edit", { name: String(u.name ?? "") }))}</h2><form action="/users/${e(u.id)}" method="post">${hidden(csrf)}<input type="hidden" name="purpose" value="profile">${userFields(u, [], new Set(), t, unit, undefined, bodyTypeScales(personScales.filter((s) => s.user_id === u.id)))}<div class="dialog-actions"><button>${T("users.save")}</button></div></form></dialog>`).join("")}`;
}
export function usersPage(
  users: Row[],
  scales: Row[],
  memberships: Map<number, Set<number>>,
  csrf: string,
  preview?: {
    scale: Row;
    users: Row[];
    digest: string;
    settingsStatus: "available" | "configured" | "unavailable";
    settings?: {
      goff: number;
      dst: number;
      ngoff: number;
      featureMask: number;
      temperatureCode: number;
      weightCode: number;
      hasWeather: boolean;
    };
  },
  fetchMode?: "verified-tls" | "plaintext-http",
  importScaleId?: number,
  language: Language = "en",
  /** Per user and scale, the screens that person can reorder there. */
  screens: Map<number, Map<number, ScreenChoice>> = new Map(),
  unit = "kg",
): string {
  const t = translator(language);
  const T = (key: MessageKey) => e(t(key));
  const showScales = severalScales(scales.length);
  return `<section><div class="page-heading"><div><h1>${T("nav.users")}</h1></div><div class="actions"><button type="button" class="secondary" data-open-dialog="import-users-dialog">${T("users.importWithings")}</button><button type="button" data-open-dialog="add-user-dialog">${T("users.add")}</button></div></div>
    ${
      preview
        ? `<dialog id="import-preview-dialog" data-auto-open><button class="dialog-close" type="button" data-close-dialog>×</button><h2>${e(t("users.importFrom", { scale: String(preview.scale.label ?? "") }))}</h2><p>${preview.settingsStatus === "configured" || scaleModel(preview.scale.model)?.classicGates ? T("users.settingsReady") : T("users.settingsIncomplete")} ${T("users.retained")}</p>
      <form action="/users/import-withings/confirm" method="post">${hidden(csrf)}<input type="hidden" name="scale_id" value="${e(preview.scale.id)}"><input type="hidden" name="capture_digest" value="${e(preview.digest)}">
      ${preview.users.length ? preview.users.map((u) => `<label><input type="checkbox" name="user_ids" value="${e(u.id)}" checked> ${e(u.fn || u.sn)} · ${e(u.sn)} · ID ${e(u.id)}</label>`).join("") : `<p>${T("users.allPresent")}</p>`}
      <div class="dialog-actions"><button>${T("users.importSelected")}</button><button type="button" class="secondary" data-close-dialog>${T("common.later")}</button></div></form></dialog>`
        : ""
    }
    ${
      users.length
        ? `<div class="wide"><table class="users-table"><thead><tr><th>${T("users.name")}</th><th>${T("users.shortName")}</th><th>${T("users.height")}</th><th>${T("users.ageDob")}</th><th>${T("users.sex")}</th>${showScales ? `<th>${T("nav.scales")}</th>` : ""}<th>${T("users.status")}</th><th></th></tr></thead><tbody>
    ${users
      .map(
        (
          u,
        ) => `<tr><td>${e(u.name)}</td><td>${e(u.short_name)}</td><td>${heightLabel(u.height_cm, unit)}</td><td>${e(u.birth_date || u.age_years)}</td><td>${u.sex === 0 ? T("users.male") : T("users.female")}</td>
      ${
        showScales
          ? `<td>${scales
              .filter((s) => memberships.get(u.id)?.has(s.id))
              .map((s) => e(s.label))
              .join(", ")}</td>`
          : ""
      }<td>${u.active ? T("users.active") : T("users.retired")}</td><td><button type="button" class="secondary" data-open-dialog="edit-user-${e(u.id)}">${T("common.edit")}</button></td></tr>`,
      )
      .join("")}</tbody></table></div>`
        : `<p class="empty">${T("dashboard.noUsers")}</p>`
    }</section>
    <dialog id="import-users-dialog"${importScaleId ? " data-auto-open" : ""}><button type="button" class="dialog-close" data-close-dialog>×</button><h2>${T("users.importWithings")}</h2>
      <p>${T("users.importIntro")}</p>
      ${fetchMode ? `<form action="/users/fetch-withings" method="post">${hidden(csrf)}<label>${T("dashboard.scale")}<select name="scale_id" required><option value="">${T("users.chooseScale")}</option>${scales.map((s) => option(s.id, s.label, importScaleId ?? (scales.length === 1 ? scales[0].id : ""))).join("")}</select></label><button>${T("users.fetch")}</button></form>` : `<p>${T("users.importUnavailable")}</p>`}</dialog>
    <dialog id="add-user-dialog"><button type="button" class="dialog-close" data-close-dialog>×</button><h2>${T("users.add")}</h2><form action="/users" method="post">${hidden(csrf)}${userFields(null, scales, new Set(), t, unit)}<button>${T("users.save")}</button></form></dialog>
    ${users
      .map(
        (
          u,
        ) => `<dialog id="edit-user-${e(u.id)}"><button type="button" class="dialog-close" data-close-dialog>×</button><h2>${e(t("users.edit", { name: String(u.name ?? "") }))}</h2>
      <form action="/users/${e(u.id)}" method="post">${hidden(csrf)}${userFields(u, scales, memberships.get(u.id) ?? new Set(), t, unit, screens.get(u.id))}<div class="dialog-actions"><button>${T("users.save")}</button></div></form>
      <div class="dialog-actions"><form action="/users/${e(u.id)}" method="post">${hidden(csrf)}<input type="hidden" name="purpose" value="retire"><button class="secondary">${T("users.retire")}</button></form>
      <form action="/users/${e(u.id)}/delete" method="post" data-confirm="${T("users.confirmDelete")}">${hidden(csrf)}<button class="danger">${T("users.delete")}</button></form></div></dialog>`,
      )
      .join("")}`;
}
