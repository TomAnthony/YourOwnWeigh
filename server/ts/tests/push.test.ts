import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { exportBackup } from "../backup.ts";
import { PUSH_DEVICES_SETTING, PUSH_LAST_SETTING, providerToken, type ApnsReply } from "../push.ts";

// Synthetic identities; the key is generated per run and Apple is a stub.
const MAC = "02:00:00:00:00:14",
  SECRET = "0123456789abcdef",
  TOKEN = "ab".repeat(32),
  OTHER = "cd".repeat(32),
  DEVICE = { topic: "com.example.yourownweigh", environment: "development" };
const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const KEY = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "yow-push-"));
  const store = new LocalSqlite(join(dir, "source.db")),
    db = store.asD1();
  let cookie = "",
    csrf = "";
  const tasks: Promise<unknown>[] = [];
  const calls: { origin: string; path: string; headers: Record<string, string>; body: string }[] = [];
  let reply: () => ApnsReply = () => ({ status: 200 });
  const env: AppEnv = {
    DB: db,
    ALLOW_HTTP_SCALE: true,
    waitUntil: (task) => void tasks.push(task),
    apns: { keyId: "KEYID12345", teamId: "TEAMID1234", privateKey: KEY },
    apnsSend: async (origin, path, headers, body) => {
      calls.push({ origin, path, headers, body });
      return reply();
    },
  };
  const web = async (
    path: string,
    body?: URLSearchParams | Record<string, unknown>,
  ) => {
    const headers: Record<string, string> = {
      Cookie: cookie,
      Origin: "http://localhost",
    };
    if (body instanceof URLSearchParams) {
      body.set("_csrf", csrf);
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (body) {
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = csrf;
    }
    const r = await handleApp(
      new Request(`http://localhost${path}`, {
        method: body ? "POST" : "GET",
        headers,
        body:
          body instanceof URLSearchParams
            ? body.toString()
            : body
              ? JSON.stringify(body)
              : undefined,
      }),
      env,
    );
    if (r.headers.has("Set-Cookie"))
      cookie = r.headers.get("Set-Cookie")!.split(";")[0];
    return r;
  };
  const token = async (path: string) =>
    /name="_csrf" value="([a-f0-9]+)"/.exec(await (await web(path)).text())![1];
  csrf = await token("/setup");
  await web(
    "/setup",
    new URLSearchParams({
      password: "test-password",
      confirm: "test-password",
    }),
  );
  csrf = await token("/");
  await db
    .prepare(
      "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(17,'Alex','ALX',180,40,0,80,1700000000),(18,'Sam','SAM',170,35,1,70,1700000000)",
    )
    .run();
  const enrollment = await web("/api/scales/enroll", {
    device: {
      format: "YOW-BLE-device-v1",
      model: "WBS13",
      name: "Body Smart",
      mac: MAC,
      session_secret: SECRET,
      hardware_version: 0xffffff,
      bootloader_version: 2,
      firmware_version: 100,
      rescue_version: 0xffffff,
      captured_at: Math.floor(Date.now() / 1000),
    },
    timeZone: "Europe/Berlin",
  });
  assert.equal(enrollment.status, 200, await enrollment.clone().text());
  const { scaleId } = (await enrollment.json()) as any;
  await web(
    `/scales/${scaleId}`,
    new URLSearchParams({
      purpose: "device_config",
      label: "Bathroom",
      time_zone: "Europe/Berlin",
      user_ids: "17",
    }),
  );
  const post = (path: string, fields: URLSearchParams) =>
    handleApp(
      new Request(`http://scales.test${path}`, {
        method: "POST",
        body: fields,
      }),
      env,
    );
  const once = (await (
    await post("/once", new URLSearchParams({ action: "get" }))
  ).json()) as any;
  const session = (await (
    await post(
      "/session?appname=WBS13&appliver=100",
      new URLSearchParams({
        action: "new",
        auth: MAC,
        hashmethod: "sha256",
        hash: createHash("sha256")
          .update(`${MAC}:${SECRET}:${once.body.once}`)
          .digest("hex"),
        currentfw: "100",
      }),
    )
  ).json()) as any;
  const upload = async (users: number[], groups: object[]) => {
    const fields = new URLSearchParams({
      sessionid: session.body.sessionid,
      action: "batchstore",
      macaddress: MAC,
      devtype: "1",
      category: "1",
      attribstatus: "0",
      measuregrps: JSON.stringify({ measuregrps: groups }),
    });
    for (const id of users) fields.append("userid", String(id));
    const response = await post("/measure", fields);
    await Promise.all(tasks.splice(0));
    return response;
  };
  const settle = () => Promise.all(tasks.splice(0));
  const api = (method: string, path: string, body?: object, password = "test-password") =>
    handleApp(
      new Request(`http://localhost${path}`, {
        method,
        headers: { Authorization: `Basic ${btoa(`reader:${password}`)}` },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
  return {
    db,
    web,
    upload,
    settle,
    api,
    env,
    calls,
    setReply: (next: () => ApnsReply) => (reply = next),
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const NOW = Math.floor(Date.now() / 1000);
const weight = (meastime: number, grams: number) => ({
  meastime,
  measures: [{ type: 1, value: grams, unit: -3 }],
});
const stored = async (db: D1Database, key: string) =>
  JSON.parse(
    (
      await db
        .prepare("SELECT value FROM settings WHERE key=?")
        .bind(key)
        .first<{ value: string }>()
    )?.value ?? "null",
  );

test("Provider token is an ES256 JWT that is reused while fresh", async () => {
  const config = { keyId: "KEYID12345", teamId: "TEAMID1234", privateKey: KEY };
  const jwt = await providerToken(config, 1_800_000_000);
  const [header, claims, signature] = jwt.split(".");
  const decode = (part: string) =>
    JSON.parse(Buffer.from(part, "base64url").toString());
  assert.deepEqual(decode(header), { alg: "ES256", kid: "KEYID12345" });
  assert.deepEqual(decode(claims), { iss: "TEAMID1234", iat: 1_800_000_000 });
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey(pair.privateKey), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  );
  assert.equal(await providerToken(config, 1_800_000_000 + 600), jwt);
  assert.notEqual(await providerToken(config, 1_800_000_000 + 3000), jwt);
});

test("Registering a device needs the Sync API password and valid fields", async () => {
  const h = await harness();
  try {
    const path = `/api/users/17/push-devices/${TOKEN}`;
    assert.equal((await h.api("PUT", path, DEVICE, "wrong")).status, 401);
    assert.equal(
      (await h.api("PUT", path, { ...DEVICE, environment: "x" })).status,
      400,
    );
    assert.equal(
      (await h.api("PUT", path, { ...DEVICE, topic: "bad topic" })).status,
      400,
    );
    assert.equal(
      (await h.api("PUT", `/api/users/99/push-devices/${TOKEN}`, DEVICE))
        .status,
      404,
    );
    assert.equal(await stored(h.db, PUSH_DEVICES_SETTING), null);
    const ok = await h.api("PUT", path, DEVICE);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { push: "enabled" });
    // The same token registered for another user moves; it is not duplicated.
    await h.api("PUT", `/api/users/SAM/push-devices/${TOKEN}`, DEVICE);
    const list = await stored(h.db, PUSH_DEVICES_SETTING);
    assert.equal(list.length, 1);
    assert.equal(list[0].user_id, 18);
    assert.equal((await h.api("DELETE", path)).status, 200);
    assert.deepEqual(await stored(h.db, PUSH_DEVICES_SETTING), []);
    delete h.env.apns;
    assert.deepEqual(await (await h.api("PUT", path, DEVICE)).json(), {
      push: "unavailable",
    });
  } finally {
    h.cleanup();
  }
});

test("A stored reading wakes only that user's devices, once per upload", async () => {
  const h = await harness();
  try {
    await h.api("PUT", `/api/users/17/push-devices/${TOKEN}`, DEVICE);
    await h.api("PUT", `/api/users/18/push-devices/${OTHER}`, {
      ...DEVICE,
      environment: "production",
    });
    const response = await h.upload(
      [17],
      [weight(NOW - 120, 80250), weight(NOW - 60, 80300)],
    );
    assert.equal(response.status, 200);
    assert.equal(h.calls.length, 1);
    const call = h.calls[0];
    assert.equal(call.origin, "https://api.sandbox.push.apple.com");
    assert.equal(call.path, `/3/device/${TOKEN}`);
    assert.equal(call.headers["apns-topic"], DEVICE.topic);
    assert.equal(call.headers["apns-push-type"], "background");
    assert.equal(call.headers["apns-priority"], "5");
    assert.match(call.headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    // Nothing about the reading, the user or the scale leaves the server.
    assert.equal(call.body, '{"aps":{"content-available":1}}');
    const last = await stored(h.db, PUSH_LAST_SETTING);
    assert.equal(last.devices, 1);
    assert.equal(last.delivered, 1);
    // A resent upload stores nothing new and wakes nobody.
    await h.upload([17], [weight(NOW - 120, 80250), weight(NOW - 60, 80300)]);
    assert.equal(h.calls.length, 1);
  } finally {
    h.cleanup();
  }
});

test("A token Apple rejects is forgotten and the upload still succeeds", async () => {
  const h = await harness();
  try {
    await h.api("PUT", `/api/users/17/push-devices/${TOKEN}`, DEVICE);
    h.setReply(() => ({ status: 410, reason: "Unregistered" }));
    assert.equal((await h.upload([17], [weight(NOW - 60, 80250)])).status, 200);
    assert.deepEqual(await stored(h.db, PUSH_DEVICES_SETTING), []);
    const last = await stored(h.db, PUSH_LAST_SETTING);
    assert.equal(last.delivered, 0);
    assert.equal(last.error, "410 Unregistered");
    assert.ok(!JSON.stringify(last).includes(TOKEN));
    h.setReply(() => {
      throw new Error("offline");
    });
    await h.api("PUT", `/api/users/17/push-devices/${TOKEN}`, DEVICE);
    assert.equal((await h.upload([17], [weight(NOW - 30, 80300)])).status, 200);
    assert.equal(
      (await stored(h.db, PUSH_LAST_SETTING)).error,
      "connection failed",
    );
    assert.equal((await stored(h.db, PUSH_DEVICES_SETTING)).length, 1);
  } finally {
    h.cleanup();
  }
});

test("Without an APNs key nothing is sent", async () => {
  const h = await harness();
  try {
    await h.api("PUT", `/api/users/17/push-devices/${TOKEN}`, DEVICE);
    delete h.env.apns;
    await h.upload([17], [weight(NOW - 60, 80250)]);
    assert.equal(h.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

test("Registered devices are not carried in a backup export", async () => {
  const h = await harness();
  try {
    await h.api("PUT", `/api/users/17/push-devices/${TOKEN}`, DEVICE);
    const backup = JSON.stringify(await exportBackup(h.db));
    assert.ok(!backup.includes(TOKEN));
  } finally {
    h.cleanup();
  }
});
