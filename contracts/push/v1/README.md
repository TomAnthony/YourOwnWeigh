# Push wake-up (optional)

A native iOS client of the Readings API can ask the server to wake it when a new
reading is stored, so it can fetch the reading without the user opening the app.
The server sends a silent Apple push (`content-available`) through Apple's push
service. This is the one feature that contacts a hosted service at run time, so
it is **off unless the operator supplies an APNs key**. Without it, clients keep
polling as before.

What Apple sees: the device token, the app's bundle identifier and the time.
The push body is always exactly `{"aps":{"content-available":1}}`. No reading,
user or scale data leaves the server; the app fetches readings from the server
itself.

## Server setup (local Node server)

Create an APNs key (`.p8`) in the Apple developer account that signs the app, and set:

| Variable | Meaning |
| --- | --- |
| `YOW_APNS_KEY_FILE` | Path to the `.p8` file, readable only by the service user |
| `YOW_APNS_KEY_ID` | The key's ten-character ID |
| `YOW_APNS_TEAM_ID` | The developer team ID |

## Client API

Same authentication as the Readings API (username `reader`, Sync API password).

`PUT /api/users/USER/push-devices/TOKEN` registers a device for one user. `TOKEN`
is the APNs device token as lower-case hex. Body:

```json
{ "topic": "com.example.yourownweigh", "environment": "development" }
```

`topic` is the app's bundle identifier; `environment` is `development` for builds
installed from Xcode and `production` for TestFlight and App Store builds. The
reply is `{"push":"enabled"}`, or `{"push":"unavailable"}` when the server has no
APNs key (the registration is kept, nothing is sent). A token belongs to one
user at a time; registering it again moves it. Register on every launch: the
server keeps the 50 most recent devices.

`DELETE /api/users/USER/push-devices/TOKEN` removes it.

## Behaviour

- One push per device per upload, after the upload is committed, for readings
  attributed to the registered user (including a later manual assignment).
- Delivery is never awaited by the scale's upload and never retried. iOS may delay
  or drop silent pushes, so clients must still sync when opened.
- A token Apple reports as invalid is forgotten.
- Registered devices are not part of a backup export.
