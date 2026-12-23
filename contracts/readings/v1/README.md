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
  `ordering_time`, `attribution`, `candidate_ids` and `health_sync_acknowledged_at`.
  `attribution` says how the reading reached the person: `device` (the scale
  recognised them), `manual` (assigned by hand) or `import` (from a Withings
  data export; `scale` is then the scale it was filed under, not proof of the
  device that measured it).
- `weight_kg` (JSON number), `value` (integer) and `unit` (decimal exponent),
  all `null` for a group without weight.
- `metrics`: named JSON numbers for documented whole-body metrics. Keys are
  `weight_kg`, `fat_mass_kg`, `fat_ratio_pct`, `fat_free_mass_kg`, `muscle_mass_kg`,
  `water_mass_kg`, `bone_mass_kg`, `heart_rate_bpm`, `visceral_fat_index`,
  `basal_metabolic_rate_kcal` (kcal/day), `metabolic_age_years`,
  `pulse_wave_velocity_mps` and `vascular_age_years`. Only values actually
  received are included, and no body-fat percentage is inferred from mass. The
  exception is WS-50, which never uploads fat: the server derives types 6, 8 and 5
  from its weight and impedance and marks those `measures` items `derived: true`.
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
`weight_kg` and excludes groups without weight. The Apple Health `health-sync/next`
and `health-sync/ack` endpoints also remain weight-only. Their receipt confirms a
weight import, not that body composition or heart rate was imported. Reading the
general API does not acknowledge or remove anything.

`GET /api/users/USER/health-sync/next` returns `reading.weight_kg` as a JSON number
(for example, `123.456`, without quotes), so Apple Shortcuts can write kilograms
without interpreting decimal text using the phone's locale. It returns
`reading: null` when no readings are pending.

Compatibility: earlier releases returned `weight_kg` and named `metrics` values
as decimal strings. They are now JSON numbers across `/readings`, `/weights`
and `health-sync/next`; clients should format numbers for display rather than
parse them as locale-specific text. For example, `"73.250"` becomes `73.25` and
`"72"` becomes `72`. Clients requiring exact decimal reconstruction can continue
using the unchanged raw integer `value` and exponent `unit`. Missing weight
remains `null`, and missing named metrics are omitted rather than returned as zero.

No device secrets or session credentials appear in these responses. Source metric IDs follow the [Withings API](https://developerbeta.withings.com/api-reference/).
