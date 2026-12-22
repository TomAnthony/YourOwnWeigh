import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { exportBackup } from "../backup.ts";
import { translateMessage } from "../i18n.ts";
import { webhookUrl } from "../webhooks.ts";

// Synthetic identities and values; the receiver is an in-process stub.
const MAC = "02:00:00:00:00:13",
  SECRET = "0123456789abcdef",
  HOOK = "http://ha.test:8123/api/webhook/synthetic-id";

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "yow-webhook-"));
  const store = new LocalSqlite(join(dir, "source.db")),
    db = store.asD1();
  let cookie = "",
    csrf = "";
  const tasks: Promise<unknown>[] = [];
  const calls: { url: string; init: RequestInit; body: any }[] = [];
  let reply: () => Response | Promise<Response> = () =>
    new Response("", { status: 200 });
  const env: AppEnv = {
    DB: db,
    ALLOW_HTTP_SCALE: true,
    waitUntil: (task) => void tasks.push(task),
    webhookFetch: (async (url: any, init: any) => {
      calls.push({ url: String(url), init, body: JSON.parse(init.body) });
      return reply();
    }) as typeof fetch,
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
  const saveHook = (url: string) =>
    web("/settings", new URLSearchParams({ purpose: "webhook", url }));
  return {
    db,
    web,
    upload,
    settle,
    saveHook,
    calls,
    setReply: (next: () => Response | Promise<Response>) => (reply = next),
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const NOW = Math.floor(Date.now() / 1000);
const weight = (meastime: number, grams: number, extra: object[] = []) => ({
  meastime,
  measures: [{ type: 1, value: grams, unit: -3 }, ...extra],
});

test("Webhook URLs must be http or https", () => {
  assert.equal(webhookUrl("  "), "");
  assert.equal(
    webhookUrl("http://ha.local:8123/api/webhook/x"),
    "http://ha.local:8123/api/webhook/x",
  );
  assert.equal(webhookUrl("ftp://ha.local/x"), null);
  assert.equal(webhookUrl("not a url"), null);
  assert.equal(webhookUrl("http://user:secret@ha.local/x"), null);
  assert.equal(webhookUrl(`https://ha.local/${"x".repeat(2100)}`), null);
});

test("Nothing is sent until a webhook is configured", async () => {
  const h = await harness();
  try {
    assert.equal((await h.upload([17], [weight(NOW - 60, 80250)])).status, 200);
    assert.equal(h.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

test("A new reading notifies once, carrying only the event and user", async () => {
  const h = await harness();
  try {
    assert.equal((await h.saveHook(HOOK)).status, 303);
    const groups = [weight(NOW - 60, 80250)];
    assert.equal((await h.upload([17], groups)).status, 200);
    assert.equal(h.calls.length, 1);
    const { url, init, body } = h.calls[0];
    assert.equal(url, HOOK);
    assert.equal(init.method, "POST");
    assert.equal(
      (init.headers as Record<string, string>)["Content-Type"],
      "application/json",
    );
    // The whole body: no measurements, scale name, timestamp or reading id.
    assert.deepEqual(body, {
      version: 1,
      event: "reading.created",
      user: { id: 17, name: "Alex", short_name: "ALX" },
    });
    // The scale retries the identical upload: stored once, announced once.
    assert.equal((await h.upload([17], groups)).status, 200);
    assert.equal(h.calls.length, 1);
    assert.match(
      await (await h.web("/settings")).text(),
      /delivered \(HTTP 200\)/,
    );
  } finally {
    h.cleanup();
  }
});

test("A backlog for one user notifies that user exactly once", async () => {
  const h = await harness();
  try {
    await h.saveHook(HOOK);
    // Three groups in one upload carry no values in the notification, so the
    // receiver is told once to re-sync the user rather than three times.
    await h.upload(
      [17],
      [
        weight(NOW - 60, 81000),
        weight(NOW - 86400, 80000),
        weight(NOW - 3600, 80500),
      ],
    );
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].body, {
      version: 1,
      event: "reading.created",
      user: { id: 17, name: "Alex", short_name: "ALX" },
    });
  } finally {
    h.cleanup();
  }
});

test("A failing receiver never affects the scale and is reported in Settings", async () => {
  const h = await harness();
  try {
    await h.saveHook(HOOK);
    h.setReply(() => {
      throw new Error(
        "ECONNREFUSED http://ha.test:8123/api/webhook/synthetic-id",
      );
    });
    assert.equal((await h.upload([17], [weight(NOW - 60, 80250)])).status, 200);
    const stored = await h.db
      .prepare("SELECT COUNT(*) AS n FROM readings")
      .first<{ n: number }>();
    assert.equal(stored!.n, 1);
    const page = await (await h.web("/settings")).text();
    assert.match(page, /failed \(connection failed\)/);
    h.setReply(() => new Response("", { status: 404 }));
    await h.upload([17], [weight(NOW - 30, 80300)]);
    assert.match(
      await (await h.web("/settings")).text(),
      /failed \(HTTP 404\)/,
    );
    const last = await h.db
      .prepare("SELECT value FROM settings WHERE key='reading_webhook_last'")
      .first<{ value: string }>();
    assert.doesNotMatch(last!.value, /synthetic-id/);
  } finally {
    h.cleanup();
  }
});

test("A delivery to the previous URL does not report on the new one", async () => {
  const h = await harness();
  try {
    await h.saveHook(HOOK);
    let release = () => {};
    const waiting = new Promise<void>((resolve) => (release = resolve));
    h.setReply(async () => {
      await waiting;
      return new Response("", { status: 500 });
    });
    const upload = h.upload([17], [weight(NOW - 60, 80250)]);
    while (!h.calls.length) await new Promise((r) => setTimeout(r, 5));
    await h.saveHook(`${HOOK}-new`);
    release();
    await upload;
    assert.match(
      await (await h.web("/settings")).text(),
      /Nothing has been sent yet/,
    );
  } finally {
    h.cleanup();
  }
});

test("An unrecognised reading is announced again when it is assigned", async () => {
  const h = await harness();
  try {
    await h.saveHook(HOOK);
    await h.upload([17, 18], [weight(NOW - 60, 75000)]);
    assert.equal(h.calls.length, 1);
    // Ambiguous attribution: announced with no user so a receiver can skip it.
    assert.deepEqual(h.calls[0].body, {
      version: 1,
      event: "reading.created",
      user: null,
    });
    const { id } = (await h.db
      .prepare("SELECT id FROM readings")
      .first<{ id: number }>())!;
    assert.equal(
      (
        await h.web(
          `/readings/${id}/assign`,
          new URLSearchParams({ user_id: "18" }),
        )
      ).status,
      303,
    );
    await h.settle();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls[1].body, {
      version: 1,
      event: "reading.assigned",
      user: { id: 18, name: "Sam", short_name: "SAM" },
    });
  } finally {
    h.cleanup();
  }
});

test("Naming a scale user announces that person once for all their readings", async () => {
  const h = await harness();
  try {
    // Three readings of a scale user this server does not know yet.
    await h.upload(
      [23],
      [
        weight(NOW - 60, 64000),
        weight(NOW - 3600, 64100),
        weight(NOW - 86400, 64200),
      ],
    );
    await h.saveHook(HOOK);
    const { id } = (await h.db
      .prepare("SELECT id FROM readings WHERE user_id IS NULL LIMIT 1")
      .first<{ id: number }>())!;
    const named = await h.web(
      `/readings/${id}/name-scale-user`,
      new URLSearchParams({
        candidate_id: "23",
        name: "Jane Doe",
        short_name: "JAN",
        height_cm: "168",
        age_years: "35",
        sex: "1",
        reference_weight_kg: "64",
      }),
    );
    assert.match(
      decodeURIComponent(named.headers.get("Location")!),
      /Scale\+user\+23\+named\+Jane\+Doe/,
    );
    await h.settle();
    const left = await h.db
      .prepare("SELECT COUNT(*) AS n FROM readings WHERE user_id IS NULL")
      .first<{ n: number }>();
    assert.equal(left!.n, 0);
    assert.deepEqual(
      h.calls.map((call) => call.body),
      [
        {
          version: 1,
          event: "reading.assigned",
          user: { id: 23, name: "Jane Doe", short_name: "JAN" },
        },
      ],
    );
  } finally {
    h.cleanup();
  }
});

test("The webhook card and its messages are translated", async () => {
  const h = await harness();
  try {
    await h.web(
      "/preferences",
      new URLSearchParams({ weight_unit: "kg", language: "de" }),
    );
    await h.saveHook(HOOK);
    const page = async () => (await h.web("/settings")).text();
    assert.match(await page(), /Webhook für Messungen/);
    assert.match(await page(), /Bisher wurde nichts gesendet/);
    const send = async (reply: () => Response) => {
      h.setReply(reply);
      const response = await h.web(
        "/settings",
        new URLSearchParams({ purpose: "webhook_test" }),
      );
      return translateMessage(
        new URL(
          response.headers.get("Location")!,
          "http://localhost",
        ).searchParams.get("notice")!,
        "de",
      );
    };
    assert.equal(
      await send(() => new Response("", { status: 200 })),
      "Test-Webhook zugestellt (HTTP 200)",
    );
    assert.match(await page(), /zugestellt \(HTTP 200\)/);
    assert.equal(
      await send(() => new Response("", { status: 404 })),
      "Test-Webhook fehlgeschlagen: HTTP 404",
    );
    assert.match(await page(), /fehlgeschlagen \(HTTP 404\)/);
    assert.equal(
      await send(() => {
        throw new Error("ECONNREFUSED");
      }),
      "Test-Webhook fehlgeschlagen: Verbindung fehlgeschlagen",
    );
    assert.equal(
      await send(() => {
        throw new DOMException("late", "TimeoutError");
      }),
      "Test-Webhook fehlgeschlagen: Zeitüberschreitung",
    );
    assert.match(await page(), /fehlgeschlagen \(Zeitüberschreitung\)/);
  } finally {
    h.cleanup();
  }
});

test("Settings validates, tests and removes the webhook; exports omit it", async () => {
  const h = await harness();
  try {
    const none = await h.web(
      "/settings",
      new URLSearchParams({ purpose: "webhook_test" }),
    );
    assert.equal(none.status, 303);
    assert.equal(h.calls.length, 0);
    assert.match(
      decodeURIComponent(none.headers.get("Location")!),
      /^\/settings\?notice=Save\+a\+webhook\+URL\+first/,
    );
    const bad = await h.saveHook("javascript:alert(1)");
    assert.match(
      decodeURIComponent(bad.headers.get("Location")!),
      /^\/settings\?notice=Webhook\+URL\+must\+be/,
    );
    assert.doesNotMatch(await (await h.web("/settings")).text(), /Send Test/);
    await h.saveHook(HOOK);
    assert.match(await (await h.web("/settings")).text(), /Send Test/);
    await h.web(
      "/settings",
      new URLSearchParams({ purpose: "webhook_test", url: HOOK }),
    );
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].body, {
      version: 1,
      event: "test",
      user: null,
    });
    assert.doesNotMatch(
      JSON.stringify(await exportBackup(h.db)),
      /synthetic-id/,
    );
    // An edited URL is saved and tested; the old one is not tested instead.
    const moved = `${HOOK}-moved`;
    await h.web(
      "/settings",
      new URLSearchParams({ purpose: "webhook_test", url: moved }),
    );
    assert.equal(h.calls[1].url, moved);
    assert.match(await (await h.web("/settings")).text(), /synthetic-id-moved/);
    await h.saveHook("");
    await h.upload([17], [weight(NOW - 60, 80250)]);
    assert.equal(h.calls.length, 2);
  } finally {
    h.cleanup();
  }
});
