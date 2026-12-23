import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { translateMessage } from "../i18n.ts";

test("one TypeScript app serves dashboard, readings API and scale sync with SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-ts-test-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  const env: AppEnv = {
    DB: store.asD1(),
    ALLOW_HTTP_SCALE: true,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "";
  let csrf = "";
  const request = async (
    path: string,
    method = "GET",
    fields?: URLSearchParams,
    http = false,
  ): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    if (fields) headers["Content-Type"] = "application/x-www-form-urlencoded";
    return handleApp(
      new Request(
        `${http ? "http://192.168.1.20" : "https://local.test"}${path}`,
        { method, headers, body: fields?.toString() },
      ),
      env,
    );
  };
  const post = async (
    path: string,
    fields: Record<string, string>,
  ): Promise<Response> =>
    request(path, "POST", new URLSearchParams({ _csrf: csrf, ...fields }));
  try {
    const first = await request("/setup");
    assert.equal(first.status, 200);
    cookie = first.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await first.text())![1];
    assert.equal(
      (
        await request(
          "/setup",
          "POST",
          new URLSearchParams({ password: "password-123" }),
        )
      ).status,
      403,
    );
    const setup = await post("/setup", {
      bootstrap_token: "dummy-test-bootstrap-token",
      password: "password-123",
      confirm: "password-123",
    });
    assert.equal(setup.status, 303);
    cookie = setup.headers.get("set-cookie")!.split(";")[0];
    const dashboard = await request("/");
    assert.equal(dashboard.status, 200);
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await dashboard.text())![1];
    assert.match(
      await (await request("/admin")).text(),
      /Sync API Password/,
    );
    assert.equal(
      (await post("/settings", { purpose: "scale_api", action: "enable" }))
        .status,
      400,
    );
    assert.equal(
      (
        await request(
          "/once",
          "POST",
          new URLSearchParams({ action: "get" }),
          true,
        )
      ).status,
      200,
    );

    assert.equal(
      (
        await post("/scales", {
          label: "Bathroom",
          mac: "24:E4:2F:12:34:56",
          secret: "private-device-secret",
        })
      ).status,
      303,
    );
    assert.equal(
      (
        await post("/users", {
          name: "Sam",
          short_name: "SAM",
          height_cm: "181",
          age_years: "40",
          sex: "0",
          reference_weight_kg: "73",
          scales: "1",
        })
      ).status,
      303,
    );
    assert.equal(
      (
        await post("/scales/1", {
          purpose: "fixture",
          endpoint: "screen",
          fixture: '{"status":0,"body":{"device":[],"user":[]}}',
        })
      ).status,
      303,
    );
    assert.equal(
      (
        await post("/scales/1", {
          purpose: "fixture",
          endpoint: "summary",
          fixture: '{"status":0,"body":[]}',
        })
      ).status,
      303,
    );
    assert.equal(
      (
        await post("/scales/1", {
          purpose: "config",
          label: "Bathroom",
          time_zone: "Europe/Berlin",
          goff: "3600",
          dst: "0",
          ngoff: "3600",
          feature_mask: "7",
          beta_ws: "0",
          temp_code: "13",
          weight_code: "14",
          settings_ready: "1",
        })
      ).status,
      303,
    );
    assert.match(
      await (await request("/scales")).text(),
      /class="badge">Ready</,
    );
    assert.match(await (await request("/users")).text(), /Sam/);
    assert.match(
      await (await request("/admin")).text(),
      /Sync API Password/,
    );

    const once = await request(
      "/once",
      "POST",
      new URLSearchParams({ action: "get" }),
      true,
    );
    assert.equal(once.status, 200);
    const nonce = ((await once.json()) as { body: { once: string } }).body.once;
    const hash = Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            `24:E4:2F:12:34:56:private-device-secret:${nonce}`,
          ),
        ),
      ),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const session = await request(
      "/session",
      "POST",
      new URLSearchParams({
        action: "new",
        auth: "24:E4:2F:12:34:56",
        hash,
        hashmethod: "sha256",
      }),
      true,
    );
    assert.equal(session.status, 200, await session.clone().text());
    const sid = ((await session.json()) as { body: { sessionid: string } }).body
      .sessionid;
    const measure = new URLSearchParams({
      action: "batchstore",
      sessionid: sid,
      macaddress: "24:E4:2F:12:34:56",
      userid: "1",
      devtype: "1",
      category: "1",
      attribstatus: "0",
      measuregrps: JSON.stringify({
        measuregrps: [
          {
            meastime: Math.floor(Date.now() / 1000),
            measures: [{ value: 73250, type: 1, unit: -3 }],
          },
        ],
      }),
    });
    assert.equal(
      (await request("/measure", "POST", measure, true)).status,
      200,
    );
    assert.equal(
      (await request("/measure", "POST", measure, true)).status,
      200,
    );
    assert.match(await (await request("/")).text(), /73\.25 kg/);
    assert.match(await (await request("/readings")).text(), /73\.25 kg/);
    assert.match(await (await request("/readings")).text(), /Not Acknowledged/);
    const api = await handleApp(
      new Request("https://local.test/api/users/1/weights", {
        headers: { Authorization: `Basic ${btoa("reader:reader-password")}` },
      }),
      env,
    );
    assert.equal(api.status, 401);
    assert.equal(
      (
        await post("/settings", {
          purpose: "api_password",
          current_admin: "password-123",
          new: "reader-password",
          confirm: "reader-password",
        })
      ).status,
      303,
    );
    const healthUrl = "https://local.test/api/users/1/health-sync";
    const healthAuth = {
      Authorization: `Basic ${btoa("reader:reader-password")}`,
    };
    const namedWeights = await handleApp(
      new Request("https://local.test/api/users/sam/weights", {
        headers: healthAuth,
      }),
      env,
    );
    assert.equal(namedWeights.status, 200);
    const listed = await handleApp(
      new Request("https://local.test/api/users", { headers: healthAuth }),
      env,
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(
      ((await listed.json()) as { users: { id: number }[] }).users.map(
        (u) => u.id,
      ),
      [1],
    );
    assert.equal(
      (await handleApp(new Request("https://local.test/api/users"), env))
        .status,
      401,
    );
    const namedData = (await namedWeights.json()) as {
      user: { id: number };
      readings: {
        weight_kg: number;
        health_sync_acknowledged_at: string | null;
        health_sync_acknowledged: Record<string, string>;
      }[];
    };
    assert.equal(namedData.user.id, 1);
    assert.equal(namedData.readings[0].weight_kg, 73.25);
    assert.deepEqual(namedData.readings[0].health_sync_acknowledged, {});
    assert.equal(namedData.readings[0].health_sync_acknowledged_at, null);
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/api/users/1/weights", {
            headers: healthAuth,
          }),
          env,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/api/users/SAM/weights"),
          env,
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/api/users/XYZ/weights", {
            headers: healthAuth,
          }),
          env,
        )
      ).status,
      404,
    );
    const pending = await handleApp(
      new Request(
        "https://local.test/api/users/SAM/health-sync/next?since=1970-01-01",
        { headers: healthAuth },
      ),
      env,
    );
    assert.equal(pending.status, 200);
    const entry = (await pending.json()) as {
      reading: { id: number; weight_kg: number; date: string };
    };
    assert.equal(entry.reading.weight_kg, 73.25);
    assert.ok(entry.reading.date);
    assert.equal(
      (
        await handleApp(
          new Request(
            `https://local.test/api/users/sam/health-sync/ack?reading_id=${entry.reading.id}`,
            {
              method: "POST",
              headers: healthAuth,
            },
          ),
          env,
        )
      ).status,
      200,
    );
    // BMI has its own receipt and is still pending after the weight ack.
    const bmiPending = (await (
      await handleApp(
        new Request(
          "https://local.test/api/users/SAM/health-sync/next?since=1970-01-01&metrics=weight_kg,bmi",
          { headers: healthAuth },
        ),
        env,
      )
    ).json()) as { reading: Record<string, unknown> };
    assert.deepEqual(Object.keys(bmiPending.reading), [
      "id",
      "scale",
      "bmi",
      "date",
      "time_quality",
    ]);
    assert.equal(
      (
        await handleApp(
          new Request(
            `https://local.test/api/users/sam/health-sync/ack?reading_id=${entry.reading.id}&metric=bmi`,
            { method: "POST", headers: healthAuth },
          ),
          env,
        )
      ).status,
      200,
    );
    assert.doesNotMatch(await (await request("/")).text(), /Health Sync/);
    for (const path of ["/readings", "/users/1/readings"]) {
      const page = await (await request(path)).text();
      assert.match(page, /<span class="badge">Acknowledged<\/span>/);
      assert.match(page, /<time class="hint" datetime="\d{4}-\d\d-\d\dT/);
      // A single scale: its name tells nothing apart, so the column is left out.
      assert.doesNotMatch(page, /<th>Scale<\/th>/);
    }
    await env.DB.prepare(
      "INSERT INTO scales(label,model,mac,secret) VALUES('Guest','WBS03','020000000009','0123456789abcdef')",
    ).run();
    for (const path of ["/readings", "/users/1/readings"])
      assert.match(await (await request(path)).text(), /<th>Scale<\/th>/);
    await env.DB.prepare("DELETE FROM scales WHERE mac='020000000009'").run();
    const afterAck = (await (
      await handleApp(
        new Request("https://local.test/api/users/SAM/weights", {
          headers: healthAuth,
        }),
        env,
      )
    ).json()) as {
      readings: {
        health_sync_acknowledged_at: string | null;
        health_sync_acknowledged: Record<string, string>;
      }[];
    };
    assert.deepEqual(
      Object.keys(afterAck.readings[0].health_sync_acknowledged).sort(),
      ["bmi", "weight_kg"],
    );
    assert.match(
      afterAck.readings[0].health_sync_acknowledged.weight_kg,
      /^\d{4}-\d\d-\d\dT/,
    );
    assert.equal(
      afterAck.readings[0].health_sync_acknowledged_at,
      afterAck.readings[0].health_sync_acknowledged.weight_kg,
    );
    assert.equal(
      (
        (await (
          await handleApp(
            new Request(`${healthUrl}/next`, { headers: healthAuth }),
            env,
          )
        ).json()) as { reading: unknown }
      ).reading,
      null,
    );
    assert.equal(
      (
        await handleApp(
          new Request(`${healthUrl}/next?since=2026-02-30`, {
            headers: healthAuth,
          }),
          env,
        )
      ).status,
      400,
    );
    assert.equal((await request("/", "GET", undefined, true)).status, 308);
    const count = await store
      .asD1()
      .prepare("SELECT COUNT(*) AS count FROM readings")
      .first<{ count: number }>();
    assert.equal(count?.count, 1);
    assert.equal(
      (await post("/settings", { purpose: "scale_api", action: "disable" }))
        .status,
      400,
    );
    assert.equal(
      (
        await request(
          "/once",
          "POST",
          new URLSearchParams({ action: "get" }),
          true,
        )
      ).status,
      200,
    );
    assert.equal(
      (await post("/settings", { purpose: "scale_api", action: "enable" }))
        .status,
      400,
    );
    assert.equal(
      (
        await request(
          "/once",
          "POST",
          new URLSearchParams({ action: "get" }),
          true,
        )
      ).status,
      200,
    );
    // Imports can still bring a second active SAM, so the API keeps
    // answering 409 for it.
    await env.DB.prepare(
      "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(9001,'Other Sam','SAM',180,41,0,75,0)",
    ).run();
    const ambiguous = await handleApp(
      new Request("https://local.test/api/users/SAM/weights", {
        headers: healthAuth,
      }),
      env,
    );
    assert.equal(ambiguous.status, 409);
    assert.match(
      ((await ambiguous.json()) as { error: string }).error,
      /ambiguous short name/,
    );
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/api/users/SAM/health-sync/next", {
            headers: healthAuth,
          }),
          env,
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/api/users/1/weights", {
            headers: healthAuth,
          }),
          env,
        )
      ).status,
      200,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("reviewed capture can stage users and fixtures without sending a roster", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-capture-test-"));
  const store = new LocalSqlite(join(directory, "capture.sqlite3"));
  const env: AppEnv = {
    DB: store.asD1(),
    YOW_BOOTSTRAP_TOKEN: "test-bootstrap-token-123456",
  };
  let cookie = "";
  let csrf = "";
  const get = async (path: string) =>
    handleApp(
      new Request(`https://local.test${path}`, {
        headers: cookie ? { Cookie: cookie } : {},
      }),
      env,
    );
  const send = async (path: string, form: FormData | URLSearchParams) =>
    handleApp(
      new Request(`https://local.test${path}`, {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      }),
      env,
    );
  const post = (path: string, values: Record<string, string>) =>
    send(path, new URLSearchParams({ _csrf: csrf, ...values }));
  try {
    const setup = await get("/setup");
    cookie = setup.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await setup.text())![1];
    const created = await post("/setup", {
      bootstrap_token: "test-bootstrap-token-123456",
      password: "admin-password",
      confirm: "admin-password",
    });
    cookie = created.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(
      await (await get("/")).text(),
    )![1];
    await post("/scales", {
      label: "Bathroom",
      mac: "24:E4:2F:12:34:56",
      secret: "secret",
    });
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/once", {
            method: "POST",
            body: new URLSearchParams({ action: "get" }),
          }),
          env,
        )
      ).status,
      200,
    );
    const capture = {
      format: "WBS06-Withings-readonly-baseline-v1",
      mac: "24:E4:2F:12:34:56",
      ctp: { goff: 3600, dst: 0, ngoff: 3600 },
      ind: { fm: 3, ws: 0, tmp: 11, w: 1 },
      sp: {
        users: [
          {
            id: 17,
            fn: "Sam",
            sn: "SAM",
            ht: 1.81,
            agt: 40,
            sx: 0,
            wt: 73,
            cr: 123,
            fm: 0,
            att: 0,
            cs: "",
            ptf: 0,
            bd: 0,
          },
        ],
      },
      screen_response: { status: 0, body: { device: [], user: [] } },
      summary_response: { status: 0, body: [] },
    };
    let calls = 0;
    env.captureWithings = async (scale) => {
      calls++;
      assert.equal(scale.mac, "24E42F123456");
      return JSON.stringify(capture);
    };
    assert.match(
      await (await get("/users")).text(),
      /Fetch From Withings/,
    );
    const fetched = await post("/users/fetch-withings", {
      scale_id: "1",
      plaintext_http_ack: "1",
    });
    assert.equal(fetched.status, 303);
    assert.equal(calls, 1);
    assert.match(fetched.headers.get("location") ?? "", /preview_scale=1/);
    const upload = new FormData();
    upload.set("_csrf", csrf);
    upload.set(
      "capture",
      new File([JSON.stringify(capture)], "capture.json", {
        type: "application/json",
      }),
    );
    const staged = await send("/scales/1/capture", upload);
    assert.equal(staged.status, 303);
    const preview = await get("/users?preview_scale=1");
    const page = await preview.text();
    assert.match(page, /Import Users From/);
    assert.match(page, /Device settings are ready/);
    const digest = /name="capture_digest" value="([a-f0-9]+)"/.exec(page)![1];
    const imported = await post("/users/import-withings/confirm", {
      scale_id: "1",
      capture_digest: digest,
      user_ids: "17",
    });
    assert.equal(imported.status, 303);
    assert.equal(
      (
        await store
          .asD1()
          .prepare("SELECT COUNT(*) AS count FROM users")
          .first<{ count: number }>()
      )?.count,
      1,
    );
    const before = await store
      .asD1()
      .prepare("SELECT roster_enabled,settings_ready FROM scales WHERE id=1")
      .first<{ roster_enabled: number; settings_ready: number }>();
    assert.equal(before?.roster_enabled, 0);
    assert.equal(before?.settings_ready, 1);
    const combined = await post("/users/import-withings/confirm", {
      scale_id: "1",
      capture_digest: digest,
      import_scale_settings: "1",
      time_zone: "Europe/Berlin",
    });
    assert.equal(combined.status, 303);
    const configured = await store
      .asD1()
      .prepare(
        "SELECT settings_ready,screen_response,summary_response,time_zone,roster_enabled FROM scales WHERE id=1",
      )
      .first<{
        settings_ready: number;
        screen_response: string;
        summary_response: string;
        time_zone: string;
        roster_enabled: number;
      }>();
    assert.equal(configured?.settings_ready, 1);
    assert.ok(configured?.screen_response && configured?.summary_response);
    assert.equal(configured?.time_zone, null);
    assert.equal(configured?.roster_enabled, 0);
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/once", {
            method: "POST",
            body: new URLSearchParams({ action: "get" }),
          }),
          env,
        )
      ).status,
      200,
    );
    const bleRecord = {
      format: "YOW-BLE-device-v1",
      model: "WBS06",
      name: "Body",
      mac: "24:E4:2F:12:34:57",
      session_secret: "0123456789abcdef",
      hardware_version: 0xffffff,
      probe_identifier: "test-scale",
      bootloader_version: 4,
      firmware_version: 126,
      rescue_version: 0xffffffff,
      wifi_ssid: "Home",
      owner_host: "example.com",
      owner_transport: "https",
      captured_at: Math.floor(Date.now() / 1000),
    };
    const bleUpload = new FormData();
    bleUpload.set("_csrf", csrf);
    bleUpload.set(
      "record",
      new File([JSON.stringify(bleRecord)], "scale.yow-device.json", {
        type: "application/json",
      }),
    );
    const enrolled = await send("/scales/import-ble", bleUpload);
    assert.equal(enrolled.status, 303);
    assert.match(
      enrolled.headers.get("location") ?? "",
      /^\/scales\?notice=.*#scale-2$/,
    );
    const offer = await (await get("/users?import_scale=2")).text();
    assert.match(offer, /id="import-users-dialog" data-auto-open/);
    assert.match(offer, /<option value="2" selected>/);
    const classicRecord = {
      ...bleRecord,
      format: "YOW-Classic-device-v1",
      model: "WBS03",
      name: "Withings WS30",
      mac: "00:11:22:33:44:66",
      hardware_version: 1,
      bootloader_version: 15,
      firmware_version: 101,
      owner_host: "scales.example.com",
      owner_transport: "http",
    };
    const classicUpload = new FormData();
    classicUpload.set("_csrf", csrf);
    classicUpload.set(
      "record",
      new File([JSON.stringify(classicRecord)], "ws30.yow-device.json", {
        type: "application/json",
      }),
    );
    const classicEnrolled = await send("/scales/import-ble", classicUpload);
    assert.equal(classicEnrolled.status, 303);
    assert.match(
      classicEnrolled.headers.get("location") ?? "",
      /^\/scales\?notice=.*#scale-3$/,
    );
    const classicScale = await store
      .asD1()
      .prepare(
        "SELECT model,mac,ble_owner_host,ble_owner_transport FROM scales WHERE id=3",
      )
      .first<{
        model: string;
        mac: string;
        ble_owner_host: string;
        ble_owner_transport: string;
      }>();
    assert.deepEqual(classicScale && { ...classicScale }, {
      model: "WBS03",
      mac: "001122334466",
      ble_owner_host: "scales.example.com",
      ble_owner_transport: "http",
    });
    assert.equal(
      (
        await post("/scales/3", {
          purpose: "config",
          label: "Classic Scale",
          time_zone: "Europe/Berlin",
        })
      ).status,
      303,
    );
    const classicSettings = await store
      .asD1()
      .prepare(
        "SELECT label,time_zone,settings_ready,roster_enabled FROM scales WHERE id=3",
      )
      .first();
    assert.deepEqual(
      { ...classicSettings },
      {
        label: "Classic Scale",
        time_zone: "Europe/Berlin",
        settings_ready: 0,
        roster_enabled: 0,
      },
    );
    const devicePage = await (await get("/scales")).text();
    const classicCard = devicePage.slice(
      devicePage.indexOf('id="scale-3"'),
      devicePage.indexOf("</section>", devicePage.indexOf('id="scale-3"')) + 10,
    );
    assert.match(classicCard, /class="badge">Ready</);
    const classicModal = devicePage
      .split('id="edit-device-3"')[1]
      .split("</dialog>")[0];
    assert.doesNotMatch(
      classicModal,
      /name="feature_mask"|name="roster_enabled"/,
    );
    assert.equal((await post("/users/17/delete", {})).status, 303);
    assert.equal(
      (
        await store
          .asD1()
          .prepare("SELECT COUNT(*) AS count FROM users")
          .first<{ count: number }>()
      )?.count,
      0,
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("enrollment accepts only registered models and firmware-safe owner hostnames", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-host-limit-"));
  const store = new LocalSqlite(join(directory, "host-limit.sqlite3"));
  const env: AppEnv = {
    DB: store.asD1(),
    YOW_BOOTSTRAP_TOKEN: "test-bootstrap-token-123456",
  };
  let cookie = "";
  let csrf = "";
  const enroll = async (record: Record<string, unknown>) => {
    const form = new FormData();
    form.set("_csrf", csrf);
    form.set("label", "Enrollment boundary test");
    form.set(
      "record",
      new File([JSON.stringify(record)], "device.yow-device.json", {
        type: "application/json",
      }),
    );
    return handleApp(
      new Request("https://local.test/scales/import-ble", {
        method: "POST",
        headers: { Cookie: cookie },
        body: form,
      }),
      env,
    );
  };
  try {
    const setup = await handleApp(
      new Request("https://local.test/setup", {
        headers: cookie ? { Cookie: cookie } : {},
      }),
      env,
    );
    cookie = setup.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await setup.text())![1];
    const initialized = await handleApp(
      new Request("https://local.test/setup", {
        method: "POST",
        headers: { Cookie: cookie },
        body: new URLSearchParams({
          _csrf: csrf,
          bootstrap_token: "test-bootstrap-token-123456",
          password: "password-123",
          confirm: "password-123",
        }),
      }),
      env,
    );
    assert.equal(initialized.status, 303);
    cookie = initialized.headers.get("set-cookie")!.split(";")[0];
    const dashboard = await handleApp(
      new Request("https://local.test/", { headers: { Cookie: cookie } }),
      env,
    );
    assert.equal(dashboard.status, 200);
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await dashboard.text())![1];
    const base = (model: string, mac: string, firmware: number) => ({
      format: model === "WBS06" ? "YOW-BLE-device-v1" : "YOW-Classic-device-v1",
      model,
      name: model === "WBS06" ? "Body" : model === "WBS02" ? "WS-50" : "WS-30",
      mac,
      session_secret: "0123456789abcdef",
      hardware_version: 0xffffff,
      bootloader_version: model === "WBS06" ? 4 : model === "WBS02" ? 12 : 15,
      firmware_version: firmware,
      rescue_version: 0xffffffff,
      captured_at: Math.floor(Date.now() / 1000),
      owner_transport: model === "WBS06" ? "https" : "http",
    });
    const suffix = ".example.com";
    const host = (n: number) => `${"a".repeat(n - suffix.length)}${suffix}`;
    const candidate = await enroll({
      ...base("WBS06", "02:00:00:00:00:05", 100),
      model: "WBS05", name: "Body+", bootloader_version: 6,
      owner_host: host(48),
    });
    assert.equal(candidate.status, 303);
    assert.match(new URL(candidate.headers.get("location")!, "https://local.test").searchParams.get("notice")!, /Choose its users/);
    // BLE models stay at the documented 48-byte firmware cap;
    // classic models (WS-30/WBS02) keep their 59-byte patch buffer limit.
    const accepted = await enroll({
      ...base("WBS06", "24:E4:2F:12:34:57", 126),
      owner_host: host(48),
    });
    assert.equal(accepted.status, 303, await accepted.clone().text());
    const overBle = await enroll({
      ...base("WBS06", "24:E4:2F:12:34:58", 126),
      owner_host: host(49),
    });
    assert.equal(overBle.status, 303);
    const acceptedClassic = await enroll({
      ...base("WBS02", "02:00:00:00:00:50", 1023),
      owner_host: host(59),
    });
    assert.equal(
      acceptedClassic.status,
      303,
      await acceptedClassic.clone().text(),
    );
    const overClassic = await enroll({
      ...base("WBS02", "02:00:00:00:00:51", 1023),
      owner_host: host(60),
    });
    assert.equal(overClassic.status, 303);
    for (const [index, model] of [
      "UNKNOWN",
      "__proto__",
      "constructor",
      "toString",
    ].entries()) {
      const record: Record<string, unknown> = {
        ...base(
          "WBS02",
          `02:00:00:00:01:${index.toString(16).padStart(2, "0")}`,
          1023,
        ),
        model,
      };
      // Missing format must not match an inherited object's undefined profile.
      delete record.format;
      delete record.owner_transport;
      const rejected = await enroll(record);
      assert.equal(rejected.status, 303);
    }
    const stored = await store
      .asD1()
      .prepare("SELECT model,ble_owner_host AS host FROM scales ORDER BY model")
      .all();
    assert.deepEqual(
      stored.results.map((row) => ({ ...row })),
      [
        { model: "WBS02", host: host(59) },
        { model: "WBS05", host: host(48) },
        { model: "WBS06", host: host(48) },
      ],
    );

    // Imports made with the contributor's earlier bridge keep working, but
    // new records are always stored under the canonical firmware model code.
    const oldExport = {
      ...base("WBS02", "02:00:00:00:00:52", 1023),
      model: "WS50",
      owner_host: host(59),
    };
    assert.equal((await enroll(oldExport)).status, 303);
    assert.equal(
      (
        await store
          .prepare("SELECT model FROM scales WHERE mac='020000000052'")
          .first<{ model: string }>()
      )?.model,
      "WBS02",
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("portable PBKDF2 hash logs in and admin rotation invalidates other sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-password-test-"));
  const store = new LocalSqlite(join(directory, "password.sqlite3"));
  const env: AppEnv = { DB: store.asD1() };
  const oldHash =
    "pbkdf2_sha256$600000$000102030405060708090a0b0c0d0e0f$" +
    "5e470be3aac01b9df58840e2db41d217a2e240bc493fcb1aa0f4bbdc30c660f7";
  await store
    .asD1()
    .batch([
      store
        .asD1()
        .prepare("INSERT INTO settings(key,value) VALUES('admin_password',?)")
        .bind(oldHash),
      store
        .asD1()
        .prepare("INSERT INTO settings(key,value) VALUES('auth_version','3')"),
    ]);
  async function login(): Promise<{ cookie: string; csrf: string }> {
    const page = await handleApp(new Request("https://local.test/login"), env);
    const cookie = page.headers.get("set-cookie")!.split(";")[0];
    const csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await page.text())![1];
    const signed = await handleApp(
      new Request("https://local.test/login", {
        method: "POST",
        headers: { Cookie: cookie },
        body: new URLSearchParams({
          _csrf: csrf,
          username: "admin",
          password: "admin-password-123",
        }),
      }),
      env,
    );
    assert.equal(signed.status, 303);
    return { cookie: signed.headers.get("set-cookie")!.split(";")[0], csrf };
  }
  try {
    const first = await login(),
      second = await login();
    const page = await handleApp(
      new Request("https://local.test/admin", {
        headers: { Cookie: first.cookie },
      }),
      env,
    );
    const csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await page.text())![1];
    const changed = await handleApp(
      new Request("https://local.test/settings", {
        method: "POST",
        headers: { Cookie: first.cookie },
        body: new URLSearchParams({
          _csrf: csrf,
          purpose: "admin_password",
          current: "admin-password-123",
          new: "new-password-123",
          confirm: "new-password-123",
        }),
      }),
      env,
    );
    assert.equal(changed.status, 303);
    const rotated = await store
      .asD1()
      .prepare("SELECT password_hash AS value FROM accounts WHERE username='admin'")
      .first<{ value: string }>();
    assert.match(rotated?.value ?? "", /^pbkdf2_sha256\$100000\$/);
    assert.equal(
      await store
        .asD1()
        .prepare("SELECT 1 AS found FROM settings WHERE key='admin_password'")
        .first(),
      null,
    );
    assert.equal(
      (
        await handleApp(
          new Request("https://local.test/", {
            headers: { Cookie: first.cookie },
          }),
          env,
        )
      ).status,
      200,
    );
    const stale = await handleApp(
      new Request("https://local.test/", {
        headers: { Cookie: second.cookie },
      }),
      env,
    );
    assert.equal(stale.status, 303);
    assert.equal(stale.headers.get("location"), "/login");
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a WBS06 user limit counts seed people that were not imported", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-ts-test-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  const env: AppEnv = {
    DB: store.asD1(),
    ALLOW_HTTP_SCALE: true,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "";
  let csrf = "";
  const post = (path: string, fields: Record<string, string>) =>
    handleApp(
      new Request(`https://local.test${path}`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
      }),
      env,
    );
  try {
    const first = await handleApp(new Request("https://local.test/setup"), env);
    cookie = first.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await first.text())![1];
    const setup = await post("/setup", {
      bootstrap_token: "dummy-test-bootstrap-token",
      password: "password-123",
      confirm: "password-123",
    });
    assert.equal(setup.status, 303);
    cookie = setup.headers.get("set-cookie")!.split(";")[0];
    const dashboard = await handleApp(
      new Request("https://local.test/", { headers: { Cookie: cookie } }),
      env,
    );
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await dashboard.text())![1];
    await post("/scales", {
      label: "Bathroom",
      mac: "24:E4:2F:12:34:56",
      secret: "private-device-secret",
    });
    // Seven Withings people stay on the scale; none was imported locally.
    const seed = Array.from({ length: 7 }, (_, i) => ({ id: 5000 + i, sn: "OLD" }));
    await env.DB.prepare(
      "UPDATE scales SET model='WBS06',settings_ready=1,roster_snapshot=? WHERE id=1",
    )
      .bind(JSON.stringify(seed))
      .run();
    const user = (name: string) => ({
      name,
      short_name: name.slice(0, 3).toUpperCase(),
      height_cm: "170",
      age_years: "40",
      sex: "1",
      reference_weight_kg: "60",
      scales: "1",
    });
    // Neither date of birth nor age: the notice names what is missing.
    const noAge = await post("/users", { ...user("Ann"), age_years: "" });
    assert.equal(
      new URL(noAge.headers.get("location")!, "https://local.test").searchParams.get("notice"),
      "Enter a date of birth or an age",
    );
    assert.equal(
      translateMessage("Enter a date of birth or an age", "de"),
      "Gib ein Geburtsdatum oder ein Alter an",
    );
    const tooShort = await post("/users", { ...user("Ann"), height_cm: "50" });
    assert.equal(
      new URL(tooShort.headers.get("location")!, "https://local.test").searchParams.get("notice"),
      "Height must be between 80 and 250 cm",
    );
    assert.equal((await post("/users", user("Alice"))).status, 303);
    const rejected = await post("/users", user("Bob"));
    assert.match(
      new URL(rejected.headers.get("location")!, "https://local.test").searchParams.get("notice")!,
      /keeps 7 Withings people .* at most eight users/,
    );
    const members = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM scale_users WHERE scale_id=1",
    ).first<{ n: number }>();
    assert.equal(members?.n, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recognition weight follows the weight unit for display and entry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-recweight-test-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  const env: AppEnv = {
    DB: store.asD1(),
    ALLOW_HTTP_SCALE: true,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "";
  let csrf = "";
  const request = async (
    path: string,
    method = "GET",
    fields?: URLSearchParams,
  ): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    if (fields) headers["Content-Type"] = "application/x-www-form-urlencoded";
    return handleApp(
      new Request(`https://local.test${path}`, {
        method,
        headers,
        body: fields?.toString(),
      }),
      env,
    );
  };
  const post = (path: string, fields: Record<string, string>) =>
    request(path, "POST", new URLSearchParams({ _csrf: csrf, ...fields }));
  try {
    const first = await request("/setup");
    cookie = first.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await first.text())![1];
    const setup = await post("/setup", {
      bootstrap_token: "dummy-test-bootstrap-token",
      password: "password-123",
      confirm: "password-123",
    });
    cookie = setup.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(
      await (await request("/")).text(),
    )![1];

    // A user stored at 73 kg while the default unit is kilograms.
    assert.equal(
      (
        await post("/users", {
          name: "Sam",
          short_name: "SAM",
          height_cm: "181",
          age_years: "40",
          sex: "0",
          reference_weight_kg: "73",
        })
      ).status,
      303,
    );
    const kgView = await (await request("/users")).text();
    assert.match(kgView, /Recognition Weight \(kg\)/);
    assert.match(kgView, /name="reference_weight_kg"/);

    // Switch to pounds: the field becomes a single lb input, pre-filled.
    assert.equal(
      (await post("/preferences", { weight_unit: "lb" })).status,
      303,
    );
    const lbView = await (await request("/users")).text();
    assert.match(lbView, /Recognition Weight \(lb\)/);
    assert.match(lbView, /name="reference_weight_lb"[^>]*value="160.9"/);
    assert.doesNotMatch(lbView, /name="reference_weight_kg"/);
    // A user entered in pounds is stored in kilograms.
    assert.equal(
      (
        await post("/users", {
          name: "Pat",
          short_name: "PAT",
          height_cm: "170",
          age_years: "35",
          sex: "1",
          reference_weight_lb: "154",
        })
      ).status,
      303,
    );
    const pat = await env.DB.prepare(
      "SELECT reference_weight_kg AS kg FROM users WHERE short_name='PAT'",
    ).first<{ kg: number }>();
    assert.equal(pat?.kg, 69.85); // round(154 / 2.2046226218487757, 2)

    // Saving the form unchanged keeps the exact weight behind the rounded one.
    const sam = async () =>
      (await env.DB.prepare(
        "SELECT id,reference_weight_kg AS kg FROM users WHERE short_name='SAM'",
      ).first<{ id: number; kg: number }>())!;
    const profile = {
      name: "Sam",
      short_name: "SAM",
      height_cm: "181",
      age_years: "40",
      sex: "0",
      reference_weight_stored_kg: "73",
    };
    const { id } = await sam();
    await post(`/users/${id}`, { ...profile, reference_weight_lb: "160.9" });
    assert.equal((await sam()).kg, 73);
    await post(`/users/${id}`, { ...profile, reference_weight_lb: "161" });
    assert.equal((await sam()).kg, 73.03);
    // A form opened before the unit changed still means what it showed.
    await post(`/users/${id}`, { ...profile, reference_weight_kg: "73" });
    assert.equal((await sam()).kg, 73);

    // Switch to stone and pounds: the field becomes two inputs.
    assert.equal(
      (await post("/preferences", { weight_unit: "st" })).status,
      303,
    );
    const stView = await (await request("/users")).text();
    assert.match(stView, /name="reference_weight_st"[^>]*value="11"/);
    assert.match(stView, /name="reference_weight_lb"[^>]*value="6.9"/); // 73 kg
    // A user entered in stone and pounds is stored in kilograms.
    assert.equal(
      (
        await post("/users", {
          name: "Lee",
          short_name: "LEE",
          height_cm: "175",
          age_years: "30",
          sex: "0",
          reference_weight_st: "11",
          reference_weight_lb: "7",
        })
      ).status,
      303,
    );
    const lee = await env.DB.prepare(
      "SELECT reference_weight_kg AS kg FROM users WHERE short_name='LEE'",
    ).first<{ kg: number }>();
    assert.equal(lee?.kg, 73.03); // round((11*14 + 7) / 2.2046226218487757, 2)

    // An empty or impossible half is refused instead of saving 11 st flat.
    for (const pounds of ["", "-5", "14"]) {
      const refused = await post("/users", {
        name: "Kim",
        short_name: "KIM",
        height_cm: "175",
        age_years: "30",
        sex: "0",
        reference_weight_st: "11",
        reference_weight_lb: pounds,
      });
      assert.match(
        refused.headers.get("Location")!,
        /Invalid\+reference_weight_lb/,
      );
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("US and UK units show and accept heights in feet and inches", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-measure-test-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  const env: AppEnv = {
    DB: store.asD1(),
    ALLOW_HTTP_SCALE: true,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "";
  let csrf = "";
  const request = async (
    path: string,
    method = "GET",
    fields?: URLSearchParams,
  ): Promise<Response> => {
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    if (fields) headers["Content-Type"] = "application/x-www-form-urlencoded";
    return handleApp(
      new Request(`https://local.test${path}`, {
        method,
        headers,
        body: fields?.toString(),
      }),
      env,
    );
  };
  const post = (path: string, fields: Record<string, string>) =>
    request(path, "POST", new URLSearchParams({ _csrf: csrf, ...fields }));
  try {
    const first = await request("/setup");
    cookie = first.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await first.text())![1];
    const setup = await post("/setup", {
      bootstrap_token: "dummy-test-bootstrap-token",
      password: "password-123",
      confirm: "password-123",
    });
    cookie = setup.headers.get("set-cookie")!.split(";")[0];
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(
      await (await request("/")).text(),
    )![1];

    // Create a user while the default units are metric.
    assert.equal(
      (
        await post("/users", {
          name: "Sam",
          short_name: "SAM",
          height_cm: "181",
          age_years: "40",
          sex: "0",
          reference_weight_kg: "73",
        })
      ).status,
      303,
    );
    const cmView = await (await request("/users")).text();
    assert.match(cmView, /181 cm/);
    // The edit form offers a single centimetres input by default.
    assert.match(cmView, /name="height_cm"/);
    assert.doesNotMatch(cmView, /name="height_ft"/);

    // US units switch weights and heights together.
    assert.equal(
      (
        await post("/preferences", {
          weight_unit: "lb",
        })
      ).status,
      303,
    );
    const ftView = await (await request("/users")).text();
    assert.doesNotMatch(ftView, /181 cm/);
    assert.match(ftView, /5′11″/); // round(181 / 2.54) = 71 in = 5 ft 11 in
    // The edit form now offers feet and inches inputs instead of centimetres.
    assert.match(ftView, /name="height_ft"/);
    assert.match(ftView, /name="height_in"/);
    assert.doesNotMatch(ftView, /name="height_cm"/);
    assert.match(ftView, /Recognition Weight \(lb\)/);
    // The existing height round-trips back into the inputs.
    assert.match(ftView, /name="height_ft" type="number"[^>]*value="5"/);
    assert.match(ftView, /name="height_in" type="number"[^>]*value="11"/);

    // A new user entered in feet and inches is stored in centimetres.
    assert.equal(
      (
        await post("/users", {
          name: "Pat",
          short_name: "PAT",
          height_ft: "6",
          height_in: "0",
          age_years: "35",
          sex: "1",
          reference_weight_lb: "176",
        })
      ).status,
      303,
    );
    const pat = await env.DB.prepare(
      "SELECT height_cm FROM users WHERE short_name='PAT'",
    ).first<{ height_cm: number }>();
    assert.equal(pat?.height_cm, 183); // round((6*12 + 0) * 2.54) = 183

    // Saving the form unchanged keeps 181 cm; 5′11″ alone would mean 180 cm.
    const sam = async () =>
      (await env.DB.prepare(
        "SELECT id,height_cm FROM users WHERE short_name='SAM'",
      ).first<{ id: number; height_cm: number }>())!;
    const profile = {
      name: "Sam",
      short_name: "SAM",
      height_stored_cm: "181",
      height_ft: "5",
      height_in: "11",
      age_years: "40",
      sex: "0",
      reference_weight_kg: "73",
    };
    const { id } = await sam();
    await post(`/users/${id}`, profile);
    assert.equal((await sam()).height_cm, 181);
    await post(`/users/${id}`, { ...profile, height_in: "10" });
    assert.equal((await sam()).height_cm, 178);
    for (const height_in of ["", "-5", "12"]) {
      const refused = await post(`/users/${id}`, { ...profile, height_in });
      assert.match(refused.headers.get("Location")!, /Invalid\+height_in/);
    }
    assert.equal((await sam()).height_cm, 178);

    // UK units use feet and inches too, metric goes back to centimetres.
    await post("/preferences", { weight_unit: "st" });
    assert.match(await (await request("/users")).text(), /5′10″/);
    await post("/preferences", { weight_unit: "kg" });
    assert.match(await (await request("/users")).text(), /178 cm/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
