# Web App And Scale Server

One TypeScript application runs on Node/SQLite or Cloudflare/D1. It serves Dashboard, Readings, Scales, Users, Sync, Account and Admin; the device HTTP protocol; the generic readings API; and the bridge broker. Bluetooth and patching stay in Python.

## Local Quick Start

Node 24+ and `npm ci` are required. From the repository root:

```sh
npm run setup:local -- --scale-host YOUR_MAC_LAN_IP
```

The dashboard is `http://127.0.0.1:8080`. Setup creates a token under `local/data/bootstrap-token.txt` and prints it until the first administrator exists. Enter it in the browser, then choose a username and an eight-character-or-longer password. A separate Sync password is optional.

For scale traffic, install [Caddy](https://caddyserver.com/docs/install) and run the generated Caddyfile using the command setup prints. Only the Caddy process needs access to ports 80/443; Node and Python must not run as root. Stop foreground processes with Ctrl-C. The generated proxy sends only scale traffic to the separate listener, whose route allowlist excludes admin, bootstrap, Sync and bridge paths. No firewall or router changes are made by setup.

The scale-only listener accepts WS-50 POST requests to `/cgi-bin/once`, `/cgi-bin/session` and `/cgi-bin/measure`, alongside the other models' existing routes. This does not expose arbitrary `/cgi-bin/*` paths. WS-50 uses HTTP on port 80. After updating the server code, restart the Node process using your existing launch command/environment; the generated Caddy configuration needs no change for these routes.

A custom HTTPS dashboard hostname does not automatically enable HTTP scale traffic at that hostname. WS-50 needs a non-redirecting port-80 route: its `/once` POST must receive JSON with `status: 0` and `body.once`, not a proxy 403/404 or an HTTPS redirect. When Caddy and Node run on the same machine with the scale-only listener enabled on `127.0.0.1:8081`, a separate site can be configured as follows (replace the example hostname and restrict access to the intended LAN):

```caddyfile
http://scale.example.net {
    reverse_proxy 127.0.0.1:8081 {
        header_up Host 127.0.0.1:8081
        header_up X-Forwarded-For {http.request.remote.host}
    }
}
```

Enable the scale-only listener with `YOW_SCALE_PORT=8081` and retain its loopback bind and expected proxy Host. If Caddy runs elsewhere, use the actual scale-only backend and appropriate network access restrictions. Never forward this site to the dashboard listener just to make scale requests succeed. After reloading the proxy, check `curl --fail-with-body http://scale.example.net/once --data 'action=get'` before triggering a real upload.

Caddy's [`tls internal`](https://caddyserver.com/docs/caddyfile/directives/tls) supplies the scale-facing certificate, with automatic trust-store installation disabled. The patched WBS06 does not authenticate that certificate. This does not make it trusted for iPhone or browser access. The local recipe deliberately uses loopback for administration; use a properly trusted HTTPS application endpoint for remote clients.

For dashboard-only development, `npm run server:start` needs no certificate or proxy. Use the main [README](../README.md) for enrollment, firmware and Wi-Fi setup.

## Environment

| Variable | Default / Purpose |
| --- | --- |
| `YOW_DB_PATH` | `local/data/yow.sqlite3`; auto-migrated SQLite |
| `YOW_PORT` / `YOW_LISTEN_HOST` | `8080` / `127.0.0.1` for the application |
| `YOW_BOOTSTRAP_TOKEN` | Optional explicit first-run token, at least 24 characters |
| `YOW_TLS_CERT` / `YOW_TLS_KEY` | Both PEM paths enable native HTTPS |
| `YOW_PUBLIC_ORIGIN` | External application origin if using native HTTPS under another hostname |
| `YOW_SCALE_PORT` | Optional separate HTTP scale-only listener; local setup uses `8081` |
| `YOW_SCALE_HOST` | `127.0.0.1`; proxy-facing bind address |
| `YOW_SCALE_PROXY_HOST` | `127.0.0.1:8081` for the setup recipe; exact allowed Host header |
| `YOW_TRUST_PROXY` | `1` behind a reverse proxy on the same machine: failed-password limits use the last `X-Forwarded-For` address of loopback requests instead of the proxy's own address. The proxy must overwrite that header (nginx: `proxy_set_header X-Forwarded-For $remote_addr;`) |

Plain HTTP application listeners refuse non-loopback binds. A generic proxy must preserve the configured Host; do not expose the loopback application through an arbitrary HTTP tunnel. The bundled scale proxy is separate. Preserve the SQLite directory, bootstrap file and `bridge-pairing.json`; the latter contains only the server's pairing hashes, not device secrets.

## Import, Sync And Settings

Approved WBS06/WS-30 enrollment stores the MAC/secret and Bluetooth observations, then fetches its profile using ordinary verified HTTPS at `scalews.withings.net`. Node and Worker use the **same** implementation, without pinning, OpenSSL or plaintext fallback. Settings apply automatically; only creating new local users needs selection. The same numeric ID means the same user, preserving local edits. Withings supplies approximate age rather than DOB; enter DOB when known.

WBS06 settings and display responses are required before its sync session can complete. If initial import fails, Finish Device Import retries. WS-30 does not adopt WBS06 display fixtures and keeps its minimal session. The server stores the profile; daily owner syncing does not call Withings. An optional read-only lookup for an unrecognised scale can use its Bluetooth MAC and secret to ask Withings for an advertised firmware URL and SHA-1. The browser receives only those offer fields, and the copyable issue report excludes credentials and users. This does not fetch or install the offered image.

WS-50 owner-server sessions use 32-hex MD5 of `<auth>:<secret>:<once>` with no `method` or `hashmethod` marker, confirmed by a native packet capture. `auth` is hashed exactly as received; MAC canonicalization is for device lookup.

For compatibility with existing WS-30 clients, classic MD5 sessions ignore a stray `method` parameter; it cannot select a different digest algorithm. A `hashmethod` marker is still rejected for these sessions. The enrolled model always determines authentication.

Enrollment accepts only own entries in the shared model registry, not inherited object properties. Imported owner hostnames use the firmware-qualified limits: 48 ASCII bytes for WBS06/WBS13/WBS04 and 59 for WS-30/WS-50, not a generic 63-byte allowance. Storage/readback accepting a longer string does not prove that the firmware's DNS/URL field can use it; see [hostname limits](../firmware/Hostname-DNS-limits.md).

Timezone arithmetic lives in TypeScript. The browser provides an IANA timezone; the server calculates UTC/current offset/next transition/next offset for both Wi-Fi responses and Bluetooth provisioning. Shared fixtures in `contracts/time/v1/` test boundary behavior and Python's wire encoding.

A Body+ (WBS05, WBS05S) and a Body Cardio (WBS04) also receive their
scale-wide setup settings (`imt`, `f`, `g`): the values from the scale's stored
capture when it has all three, the model's defaults when there is no
capture, and none of them when a capture has no usable values, so the scale
keeps what it stored. A Body Cardio is always imported from a capture and gets
its own values back. A Body+ uses local users and normally has no capture, so it
gets the defaults, including standard gravity for `g`: a scale whose original setup
set its local gravity can show a slightly different weight afterwards. Other
models send none.

A Body Cardio (WBS04) and a Body+ (WBS05, WBS05S) calculate body fat themselves,
with one method for most people and one for athletes. A person's body type
(**Users → Edit**, or their Account page) picks the method: YOW sends it in the
roster (`fm`) on the next sync. Until someone changes it, the scale keeps the
imported value, or gets the standard method. If one of a person's scales imported
them as an athlete, the form shows Athlete, and saving it applies that to all their
scales. Other models ignore the setting and do not show it.

Scale settings delivery is reported as saved or sent, never device-confirmed. Imported WBS06 roster-member edits can be queued; people skipped during enrollment stay on the scale. New local-only WBS06 profiles and WS-30 roster writes are not implemented. Captured screen/summary responses are currently replayed; weather is not a live forecast integration.

**WBS13 / Body Smart v100** uses local users instead of the older
models' Withings import. Import its Bluetooth device record, then choose up to
eight household users in **Scales → Edit Settings → Users On This Scale**.
The server waits for that selection before accepting a session, so an unfinished
import cannot silently erase the scale's roster. The selected users replace its
roster on every session; age, height, sex and recognition weight come from Users.
Assigning a reading updates that person's recognition weight from their latest
usable weigh-in; recognised uploads keep it current too. The roster includes the
measurement timestamp, so older queued readings do not replace a newer reference.
The scale receives the update on its next Wi-Fi sync. Recognition happens before
uploading, so use Complete Setup to sync first, or expect recognition to change
on the following weigh-in. Heart-rate-only groups do not change the reference.
Adult profiles within the firmware's body-composition range receive weight,
body-composition and heart-rate screens; other profiles receive weight only.
The tested minimal session, summary, screen and feature responses are generated
locally. No vendor lookup or Withings account registration is performed.

Direct WBS13 HTTPS sync to the Cloudflare Worker passed on 31 October 2026:
the scale adopted the selected existing YOW users, recognised a user and uploaded
weight, body composition and heart rate. Previously queued readings also arrived
after the required database migration was applied. The server protocol is shared
by the Node and Worker runtimes and does not depend on the operating system of
the Bluetooth bridge computer.

WBS13 uploads may contain several groups per request, including a heart-rate group
without weight. All groups are committed together before success is returned.
Raw metric IDs, integer values/exponents, positions and group metadata are stored
alongside the named values. The scale already computes body composition: uploaded
values remain authoritative. The dashboard defaults to Weight; each other known
metric becomes selectable after it first arrives, separately for each user's
history. Unknown raw types remain accessible through the API.

## OpenID Connect Sign-In

Optional: sign in through a provider such as Pocket ID, Authentik or Keycloak.

1. At the provider, create a client with a secret and the redirect URI shown under Admin → OIDC Sign-In (`https://<your-yow>/login/oidc/callback`).
2. Enter the issuer URL, client ID and client secret there and enable OIDC sign-in.
3. Give an account the e-mail address the provider reports as verified; its first login links the two. Or let YOW create accounts at the first login. Those see nothing until an administrator links people to them.

- **Passwords:** accounts can work without one, but at least one administrator keeps a password as a fallback. Password sign-in for user accounts can be switched off; the Sync API then only takes their Sync token.
- **Admin group:** if set, it decides the role at every OIDC login. Members become administrators, everyone else becomes a user, except the last administrator with a password. If the provider sends no groups, roles stay as they are. Some providers need an extra scope or mapping for the groups claim.

## Data And Backups

Use Admin → Export Database. The versioned JSON includes household users, devices and secrets, readings/raw values, memberships, settings, display baselines, audit rows and Apple Health receipts. Authentication sessions and bridge credentials are excluded. Treat exports as private.

Import uploads to bounded temporary staging (10 MiB / 50,000 rows), shows counts, then commits one SQLite transaction or D1 batch. Merge adds missing data, deduplicates readings and keeps existing user edits. Replace is explicit. Current passwords remain unless Restore Access Settings is selected; restoring them signs out sessions and revokes the bridge. Invalid rows or final-batch failures roll back. Staging expires after 15 minutes.

Backup import validates device models against the shared model registry, including WS-50 (`WBS02`). Earlier `WS50` device exports, backups and database records are normalised to `WBS02`. Merge and Replace retain linked readings and raw metrics; unknown model identifiers are rejected.

The Sync API uses HTTP Basic. An account logs in with its own username and password and only reaches the people linked to it (administrators reach everyone, unless they narrowed their view). The legacy name `reader` keeps household-wide access with the Sync API password, or with an administrator's password while the Sync API is shared. It accepts a numeric user ID or unique three-letter name. See Sync in the app and [Apple Health](../connectors/Apple%20Health/README.md). Accounts without a password create a Sync token under Account and use it as the password. Unknown users, people outside the account's scope and errors return JSON.

A [reading webhook](../contracts/webhooks/v1/README.md) can notify one URL that a
new reading arrived and for which user, set on the Admin page under Sync API Password. The
notification carries no measurement values; a receiver fetches them from the
Readings API. Delivery runs after the upload is committed and never changes the
reply to the scale.

Use [`/api/users/USER/readings`](../contracts/readings/v1/README.md) for all metrics
and raw groups. `/weights` remains weight-only. The health-sync endpoints track
weight, BMI, body fat and fat-free mass per reading and acknowledge each separately;
`next` offers only the metrics requested with `metrics` (default: weight only). See
the contract.
Migration `0008_measurement_groups.sql` makes stored weight optional and preserves
existing reading IDs and Health receipts. Local SQLite applies it automatically;
apply pending D1 migrations before deploying the updated Worker.
Migration `0017_health_sync_metrics.sql` adds a metric to Health receipts; existing
receipts become weight receipts. A Withings history imported as already in Apple Health
also gets its BMI and body composition receipts.
Migration `0018_backup_staging_ids.sql` indexes staged backup rows by ID, so restoring
a long history stays fast.
Migration `0019_challenge_peer.sql` records which address holds each scale login
code. Apply it to D1 before deploying the updated Worker, or scales cannot log in.
Migration `0009_recognition_weight.sql` tracks the reference measurement time;
existing assigned readings are picked up when the scale next requests its roster.

See [Cloudflare deployment](cloudflare/README.md) and [developer module map](ts/README.md).
