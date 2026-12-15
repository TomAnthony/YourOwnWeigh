# Architecture

```mermaid
flowchart LR
  Browser[Web Browser] <-->|HTTPS + WebSocket| App[TypeScript App]
  Bridge[Python Bridge on Mac or Linux] <-->|Outbound WSS| App
  Bridge <-->|BLE or RFCOMM| Scale[WBS06 or WS-30]
  Scale -->|Wi-Fi HTTP / HTTPS| App
  App --> DB[(SQLite or D1)]
  App -->|One-time verified HTTPS migration| Vendor[scalews.withings.net]
  Bridge -->|Pinned stock download| CDN[Withings CDN]
  Phone[Apple Health Shortcut] <-->|Sync API| App
```

The browser uses model-neutral commands. Python owns protocol framing, radio callbacks, local firmware artifacts and OTA. The server owns authentication, data, user migration and timezone math. Node's `ws` adapter and Cloudflare's Durable Object use the same broker. The server never compiles or persists firmware images.

Daily weigh-ins need only the scale and server. A household has accounts (username and password, role administrator or user; a user only reaches the people linked to the account) and one household Sync API login (`reader`, sharing the administrators' passwords by default or a separate password). Device secrets remain per scale. Imported numeric IDs identify users; no cross-account identity mapping layer is needed. Backups stage and commit in one transaction/batch against the existing schema. A person's Withings data export (ZIP or CSVs) is previewed, staged the same way and then inserted as readings with `attribution` `import`; weigh-ins the person already has are skipped.

Adding a platform means adding a Python transport. Adding a scale model also needs identity/capability rules, firmware recipe and server protocol behavior. Adding a health service means adding a client of the Sync API or a receiver of the reading webhook. These changes do not require duplicating the web application.
