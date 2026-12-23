# Readings API

Use HTTP Basic authentication with username `reader` and the household Sync API
password, which administrators find on the Admin page. A user reference is a
numeric ID or an unambiguous three-letter name.

Accounts can sign in with their own username and password too. An
administrator reaches every person; any other account only the people linked to
it. `GET /api/users` then lists only those people, `GET /api/scales` only the
scales those people are assigned to, and asking for anyone else returns `404`
like an unknown user. An administrator who narrowed their view reaches only the
people they chose. Accounts that sign in only through OpenID Connect have no
password: they create a Sync API token on their Account page and use it as the
password.

To learn about new readings without polling, set a
[reading webhook](../../webhooks/v1/README.md).

```sh
curl --user reader 'https://YOUR_SERVER/api/users/ALX/readings?since=2026-01-01&limit=100'
```

`GET /api/users` lists the active users as `users`, each with `id`, `name` and
`short_name`, so a client can discover whom to ask about. It contains no
measurements or profile details.

`GET /api/scales` lists the scales as `scales`, each with `id`, `name`, `model`,
`model_name`, `firmware_version`, `battery_pct` and `last_sync_at`. `model` is the
model code (`WBS05`) and `model_name` the short product name (`Body+`, `WS-50`), or
`null` for an unknown model. `firmware_version` is the last confirmed firmware version (an
integer), or `null` if unknown. `battery_pct` is the last level the scale reported
(0–100), or `null` if it never reported one. `last_sync_at` is when the scale last
connected (ISO 8601, UTC), or `null` before its first connection.
`name` is the current name, which readings show as `scale`. Names need not be
unique; use `id` to tell scales apart.

`GET /api/users/USER/readings` returns every stored measurement group for that
user, newest first. A weigh-in can produce several groups with the same time:
WBS13 sends weight/body composition and a separate heart-rate-only group.
Do not assume every group contains weight or treat a missing value as zero.

The response contains `user`, `readings`, `available_metrics`, and `next_cursor`.
Each reading includes:

- `id`, `scale`, `meastime`, `timestamp`, `time_quality`, `received_at`,
  `ordering_time`, `attribution`, `candidate_ids`, `health_sync_acknowledged_at`
  and `health_sync_acknowledged`.
  `attribution` says how the reading reached the person: `device` (the scale
  recognised them), `manual` (assigned by hand) or `import` (from a Withings
  data export; `scale` is then the scale it was filed under, not proof of the
  device that measured it).
- `health_sync_acknowledged_at`: the ISO time the `weight_kg` receipt was recorded,
  or `null` when the weight was not acknowledged.
- `health_sync_acknowledged`: an object from health-sync metric (`weight_kg`,
  `bmi`, `fat_ratio_pct`, `fat_free_mass_kg`) to the ISO time its receipt was
  recorded; `{}` when nothing was acknowledged.
- `weight_kg` (JSON number), `value` (integer) and `unit` (decimal exponent),
  all `null` for a group without weight.
- `metrics`: named JSON numbers for documented whole-body metrics. Keys are
  `weight_kg`, `fat_mass_kg`, `fat_ratio_pct`, `fat_free_mass_kg`, `muscle_mass_kg`,
  `water_mass_kg`, `bone_mass_kg`, `heart_rate_bpm`, `visceral_fat_index`,
  `basal_metabolic_rate_kcal` (kcal/day), `metabolic_age_years`,
  `pulse_wave_velocity_mps` and `vascular_age_years`. Only values actually
  received are included; nothing is calculated here (health-sync below calculates
  its own body-composition values).
- `measures`: the original integer `type`, `value`, `unit`, and any additional
  fields such as `position`. Physical value is `value × 10^unit`. Unknown type IDs
  are retained here without guessed labels. If several positions share a type,
  they remain separate raw entries rather than an arbitrary named whole-body value.
- `group`: the complete measurement group, including `algo` and unknown fields.
  Older stored rows without this metadata expose their timestamp and measures.

`available_metrics` lists documented types received anywhere in this user's
history, plus Weight as the default. Each entry has `type`, `key`, `label`, `unit`.
The dashboard and readings views use the same list for their Measurement selector;
each selection fetches the latest matching groups, rather than hiding older
heart-rate results behind newer weight-only uploads.

`since` is an inclusive UTC date (`YYYY-MM-DD`); `limit` is 1–1000 (default 100).
Pass `next_cursor` back as `cursor` with the same filters until it is `null`.
The cursor includes ordering time and row ID, so equal-time groups are not skipped.
Untrusted device dates use receive time for ordering and have `timestamp:null`.
The older exclusive `before` epoch filter is also accepted; prefer the cursor.

`GET /api/users/USER/weights` returns the weight-only response with numeric
`weight_kg` and excludes groups without weight. Reading the general API does not
acknowledge or remove anything.

The health-sync endpoints let a client such as the Apple Health Shortcut import
each reading once. They track four metrics per reading: `weight_kg`, `bmi`,
`fat_ratio_pct` (%) and `fat_free_mass_kg`. `weight_kg` exists when the reading
has a weight. `bmi` = weight / (height in metres)^2, rounded to 2 decimals, using
the user's profile height at request time; it is offered whenever the reading has
a weight above zero and the user has a height above zero. It has its own receipt,
so it stays pending after `weight_kg` is acknowledged, and a later change of the
profile height changes the value of a reading not acknowledged yet. `fat_ratio_pct` and `fat_free_mass_kg` are the scale's own values
when it sends exactly one measure of that type (segmented values are not
offered). Otherwise, when the reading has a weight and exactly one fat mass, above
zero and below the weight, they are calculated at request time: `fat_ratio_pct` = fat mass / weight
x 100 and `fat_free_mass_kg` = weight - fat mass, each rounded to 2 decimals.
Each metric is decided on its own, so a measured value is never replaced by a
calculated one. A Body+ (WBS05) sends fat mass only, so it is offered calculated
values. Nothing calculated (including `bmi`) is stored; the readings API
`metrics` above remain received values only and never contain `bmi`. A reading with fat mass but no weight offers neither.

`GET /api/users/USER/health-sync/next?since=YYYY-MM-DD&metrics=LIST` returns
`{user, reading}`. `since` is an inclusive UTC date filtering on the time the
server first received the reading. `metrics` is an optional comma-separated list
of the health-sync metrics the client handles, for example
`metrics=weight_kg,bmi`; it defaults to `weight_kg`. Order and duplicates do not
matter. An unknown metric or an empty list returns 400 `{"error":"invalid metrics"}`.
`reading` is the oldest (lowest `id`) reading with a requested metric pending, or
`null` when nothing is pending:

1. When `weight_kg` is requested, readings with a weight not yet acknowledged come
   first, oldest first. The reading carries `weight_kg` plus the other requested
   metrics it has and that are not acknowledged yet.
2. Only when no such reading exists (or `weight_kg` is not requested), the oldest
   reading (with or without weight) that still has an unacknowledged requested
   `bmi`, `fat_ratio_pct` or `fat_free_mass_kg`. It carries only those keys, never
   `weight_kg`.

Without `metrics`, the response is the weight-only one: a reading is offered only
when it has an unacknowledged weight, and it is `{id, scale, weight_kg, date,
time_quality}`. Readings that only hold body composition are never offered.

The reading is `{id, scale, date, time_quality}` plus one key per pending requested
metric. Values are JSON numbers (for example `123.456`, without quotes), so Apple
Shortcuts can write them without interpreting decimal text using the phone's
locale. Acknowledged, missing or unrequested metrics are omitted, not `null`.

`POST /api/users/USER/health-sync/ack?reading_id=N&metric=fat_ratio_pct`
records a receipt for that metric of that reading and answers
`{"ok":true,"reading_id":N,"metric":"fat_ratio_pct"}`. `metric` is optional and
defaults to `weight_kg`. Repeating an acknowledgement changes nothing. An unknown
`metric` returns 400 `{"error":"invalid metric"}`; a reading that does not belong
to the user or lacks that metric returns 404 `{"error":"Unknown reading"}`.

A Withings history import that counts its weigh-ins as already in Apple Health
records receipts for every health-sync metric of each imported reading, so none
of them is offered. `bmi` is included even while the user has no height, so
setting one later does not make the history pending.

A client acknowledges each metric only after writing it, and requests in `metrics`
only the metrics it can acknowledge. The current Apple Health Shortcut requests all
four.

Compatibility: earlier releases returned `weight_kg` and named `metrics` values
as decimal strings. They are now JSON numbers across `/readings`, `/weights`
and `health-sync/next`; clients should format numbers for display rather than
parse them as locale-specific text. For example, `"73.250"` becomes `73.25` and
`"72"` becomes `72`. Clients requiring exact decimal reconstruction can continue
using the unchanged raw integer `value` and exponent `unit`. Missing weight
remains `null`, and missing named metrics are omitted rather than returned as zero.

No device secrets or session credentials appear in these responses. Source metric IDs follow the [Withings API](https://developerbeta.withings.com/api-reference/).
