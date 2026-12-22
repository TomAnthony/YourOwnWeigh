# Reading Webhook

An administrator sets one URL on the **Admin** page, under Sync API Password. The
server then sends a small HTTP `POST` saying a new reading was stored and for
which user, as soon as the scale's upload has been committed. The notification
carries **no measurement values**: a receiver reacts to it by fetching the reading from the
[Readings API](../../readings/v1/README.md), which needs the Sync API
password or an account.

```json
{
  "version": 1,
  "event": "reading.created",
  "user": { "id": 17, "name": "Alex", "short_name": "ALX" }
}
```

That is the whole body. `user` is the affected user, or `null` when the reading
is unassigned or ambiguous (or for the `test` event). It is included only so a
receiver can ignore users it does not care about; nothing else about the reading
is sent, and the values come from the Readings API.

The URL must be `http://` or `https://` without a username or password in it.
**Send Test** sends a `test` event; if the URL field was edited, it saves the new
URL first. Saving an empty field turns the webhook off.

## Events

| `event` | Sent when | `user` |
| --- | --- | --- |
| `reading.created` | A scale uploads a group the server has not stored before | The recognised user, or `null` if unassigned or ambiguous |
| `reading.assigned` | An unassigned reading is assigned to a user on the Readings page, also by naming a scale user there | That user |
| `test` | **Send Test** is pressed on the Admin page | `null` |

Importing a person's Withings data export or a backup sends nothing.

Receivers should ignore events they do not know and tolerate new fields.
`version` changes only for incompatible changes.

## Delivery

- One notification per distinct affected user, not per reading: the body has no
  values, so a receiver re-syncs that user from the Readings API however many
  readings arrived. A retried upload from the scale is stored once and announced
  once.
- Delivery is attempted once, with a ten-second timeout. Any `2xx` status counts
  as delivered; redirects are not followed. There is no retry queue: the scale's
  upload is acknowledged regardless, and the reading stays available through the
  Readings API. If one notification fails, the rest of that upload is not sent.
- The Admin page shows the time and outcome of the most recent attempt.
- The request carries `Content-Type: application/json` and
  `User-Agent: YourOwnWeigh-Webhook/1`. There is no signature; treat the URL as
  the credential, as Home Assistant webhooks do.

## Privacy

The URL may be plain `http://` on a private network, so the body is kept
deliberately thin: an eavesdropper on an unencrypted hop learns at most that a
given user weighed in and when, never the measurements, which stay behind the
password-protected Readings API. Prefer `https://` where the receiver supports
it. The URL is stored in the settings table, is not included in database
exports, and is never written to logs or the delivery status. On Cloudflare the
Worker can only reach publicly routable receivers.
