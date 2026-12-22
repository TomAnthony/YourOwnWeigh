import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { exportBackup, stageBackup, commitBackup } from "../backup.ts";
import { METRICS, hasValue, namedMetrics } from "../metrics.ts";

// Synthetic identities and sensor values, retaining the observed WBS13 wire shape.
const MAC = "02:00:00:00:00:13",
  SECRET = "0123456789abcdef";
async function harness(model = "WBS13") {
  const dir = mkdtempSync(join(tmpdir(), "yow-metrics-"));
  const store = new LocalSqlite(join(dir, "source.db")),
    db = store.asD1();
  let cookie = "",
    csrf = "",
    vendorCalls = 0;
  const env: AppEnv = {
    DB: db,
    ALLOW_HTTP_SCALE: true,
    captureWithings: async () => {
      vendorCalls++;
      throw new Error(`Must not fetch ${model} vendor profile`);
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
  csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(
    await (await web("/setup")).text(),
  )![1];
  assert.equal(
    (
      await web(
        "/setup",
        new URLSearchParams({
          password: "test-password",
          confirm: "test-password",
        }),
      )
    ).status,
    303,
  );
  csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(
    await (await web("/")).text(),
  )![1];
  await db
    .prepare(
      "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(17,'Alex','ALX',180,40,0,80,1700000000),(18,'Sam','SAM',170,35,1,70,1700000000)",
    )
    .run();
  const post = (path: string, fields: Record<string, string>) =>
    handleApp(
      new Request(`http://scales.test${path}`, {
        method: "POST",
        body: new URLSearchParams(fields),
      }),
      env,
    );
  const open = async () => {
    const challenge = (await (
      await post("/once", { action: "get" })
    ).json()) as any;
    return post(`/session?appname=${model}&appliver=100`, {
      action: "new",
      auth: MAC,
      hashmethod: "sha256",
      hash: createHash("sha256")
        .update(`${MAC}:${SECRET}:${challenge.body.once}`)
        .digest("hex"),
      currentfw: "100",
    });
  };
  const device = {
    format: "YOW-BLE-device-v1",
    model,
    name: model.startsWith("WBS05") ? "Body+" : "Body Smart",
    mac: MAC,
    session_secret: SECRET,
    hardware_version: 0xffffff,
    bootloader_version: { WBS05: 6, WBS05S: 8 }[model] ?? 2,
    firmware_version: 100,
    rescue_version: 0xffffff,
    captured_at: Math.floor(Date.now() / 1000),
  };
  const enrollment = await web("/api/scales/enroll", {
    device,
    timeZone: "Europe/Berlin",
  });
  assert.equal(enrollment.status, 200, await enrollment.clone().text());
  const info = (await enrollment.json()) as any;
  assert.equal(info.localRoster, true);
  assert.equal(vendorCalls, 0);
  assert.equal((await open()).status, 503); // Never clear an unconfigured scale's existing roster.
  const settings = new URLSearchParams({
    purpose: "device_config",
    label: `Test ${model}`,
    time_zone: "Europe/Berlin",
    user_ids: "17",
  });
  assert.equal((await web(`/scales/${info.scaleId}`, settings)).status, 303);
  const api = (path: string, method = "GET") =>
    handleApp(
      new Request(`https://app.test${path}`, {
        method,
        headers: { Authorization: `Basic ${btoa("reader:test-password")}` },
      }),
      env,
    );
  return {
    dir,
    store,
    db,
    env,
    web,
    post,
    open,
    api,
    scaleId: info.scaleId,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Health sync and general readings return numeric kilograms with unchanged raw values", async () => {
  const h = await harness();
  try {
    const session = (await (await h.open()).json()) as any;
    const timestamp = Math.floor(Date.now() / 1000) - 60;
    // A German-locale Shortcut can misread the string "123.456" as 123456 kg.
    // Include fractional, trailing-zero and whole-kilogram readings.
    const cases = [
      { value: 123456, unit: -3, kilograms: 123.456 },
      { value: 73250, unit: -3, kilograms: 73.25 },
      { value: 80000, unit: -3, kilograms: 80 },
    ];
    for (const [index, sample] of cases.entries()) {
      assert.equal(
        (
          await h.post("/measure", {
            sessionid: session.body.sessionid,
            action: "batchstore",
            macaddress: MAC,
            userid: "17",
            devtype: "1",
            category: "1",
            attribstatus: "0",
            measuregrps: JSON.stringify({
              measuregrps: [
                {
                  meastime: timestamp + index,
                  measures: [
                    { type: 1, value: sample.value, unit: sample.unit },
                  ],
                },
              ],
            }),
          })
        ).status,
        200,
      );
      const response = await h.api("/api/users/ALX/health-sync/next");
      assert.equal(response.status, 200);
      const health = (await response.json()) as any;
      assert.equal(typeof health.reading.weight_kg, "number");
      assert.equal(health.reading.weight_kg, sample.kilograms);
      for (const endpoint of ["readings", "weights"]) {
        const data = (await (
          await h.api(`/api/users/17/${endpoint}`)
        ).json()) as any;
        assert.equal(typeof data.readings[0].weight_kg, "number");
        assert.equal(data.readings[0].weight_kg, sample.kilograms);
        if (endpoint === "readings")
          assert.equal(data.readings[0].metrics.weight_kg, sample.kilograms);
        assert.equal(data.readings[0].value, sample.value);
        assert.equal(data.readings[0].unit, sample.unit);
      }
      assert.equal(
        (
          await h.api(
            `/api/users/17/health-sync/ack?reading_id=${health.reading.id}`,
            "POST",
          )
        ).status,
        200,
      );
    }
    const empty = (await (
      await h.api("/api/users/ALX/health-sync/next")
    ).json()) as any;
    assert.equal(empty.reading, null);
  } finally {
    h.cleanup();
  }
});

test("readings API serializes every named metric as a number and preserves raw groups", async () => {
  const h = await harness();
  try {
    const session = (await (await h.open()).json()) as any;
    const group = {
      meastime: Math.floor(Date.now() / 1000) - 60,
      measures: [
        { type: 1, value: 75250, unit: -3 },
        { type: 8, value: 1850, unit: -2 },
        { type: 6, value: 2458, unit: -2 },
        { type: 5, value: 56750, unit: -3 },
        { type: 76, value: 5375, unit: -2 },
        { type: 77, value: 4210, unit: -2 },
        { type: 88, value: 300, unit: -2 },
        { type: 11, value: 72, unit: 0 },
        { type: 170, value: 0, unit: -1 },
        { type: 226, value: 180, unit: 1 },
        { type: 227, value: 42, unit: 0 },
        { type: 91, value: 682, unit: -2 },
        { type: 155, value: 39, unit: 0 },
        { type: 189, value: 500, unit: 0, position: 6 },
      ],
    };
    assert.equal(
      (
        await h.post("/measure", {
          sessionid: session.body.sessionid,
          action: "batchstore",
          macaddress: MAC,
          userid: "17",
          devtype: "1",
          category: "1",
          attribstatus: "0",
          measuregrps: JSON.stringify({ measuregrps: [group] }),
        })
      ).status,
      200,
    );
    const response = await h.api("/api/users/ALX/readings");
    assert.equal(response.status, 200);
    const data = (await response.json()) as any;
    const reading = data.readings[0];
    assert.deepEqual(reading.metrics, {
      weight_kg: 75.25,
      fat_mass_kg: 18.5,
      fat_ratio_pct: 24.58,
      fat_free_mass_kg: 56.75,
      muscle_mass_kg: 53.75,
      water_mass_kg: 42.1,
      bone_mass_kg: 3,
      heart_rate_bpm: 72,
      visceral_fat_index: 0,
      basal_metabolic_rate_kcal: 1800,
      metabolic_age_years: 42,
      pulse_wave_velocity_mps: 6.82,
      vascular_age_years: 39,
    });
    assert.deepEqual(
      Object.keys(reading.metrics).sort(),
      METRICS.map((m) => m.key).sort(),
    );
    for (const value of Object.values(reading.metrics)) {
      assert.equal(typeof value, "number");
      assert.ok(Number.isFinite(value));
    }
    assert.equal(reading.weight_kg, reading.metrics.weight_kg);
    assert.equal(reading.value, 75250);
    assert.equal(reading.unit, -3);
    assert.deepEqual(reading.measures, group.measures);
    assert.deepEqual(reading.group, group);
    const stored = await h.db
      .prepare("SELECT measures_json,group_json FROM readings")
      .first<any>();
    assert.deepEqual(JSON.parse(stored.measures_json), group.measures);
    assert.deepEqual(JSON.parse(stored.group_json), group);
  } finally {
    h.cleanup();
  }
});

test("numeric named metrics preserve legacy weights and omit missing or segmented values", () => {
  assert.deepEqual(
    namedMetrics({
      weight_value: 73250,
      weight_unit: -3,
      measures_json: "[]",
    }),
    { weight_kg: 73.25 },
  );
  assert.deepEqual(
    namedMetrics({
      weight_value: null,
      weight_unit: null,
      measures_json: JSON.stringify([
        { type: 11, value: 72, unit: 0 },
        { type: 8, value: 123, unit: -2, position: 1 },
        { type: 8, value: 234, unit: -2, position: 2 },
      ]),
    }),
    { heart_rate_bpm: 72 },
  );
});

// WBS05S is the same Body+ product, so it shares WBS05's server branches. Real
// WBS05S weigh-ins have synced to a YOW server; the /measure payload below is
// WBS05's shape, not a captured WBS05S request.
for (const model of ["WBS05", "WBS05S"]) test(`${model} imports local users, serves its display profile and accepts grouped weight/composition readings`, async () => {
  const h = await harness(model);
  try {
    // Enrollment defaults: ordinary features, Celsius and kilograms.
    const row = (await h.db.prepare("SELECT * FROM scales WHERE id=?").bind(h.scaleId).first<any>())!;
    assert.deepEqual([row.model, row.feature_mask, row.temp_code, row.weight_code], [model, 3, 11, 1]);
    const page = await (await h.web("/scales")).text();
    assert.match(page, /Users On This Scale/);
    assert.doesNotMatch(page, /Finish Device Import|Import Users From Withings/);
    for (let repeat = 0; repeat < 2; repeat++) {
      const response = await h.open();
      assert.equal(response.status, 200);
      const session = (await response.json() as any).body;
      assert.deepEqual(session.ind, {
        stp: 0, fm: 3, ws: 0, tmp: 11, w: 1,
        imt: 1, f: 0, g: 98067,
      });
      assert.equal(session.sp.users[0].id, 17);
      assert.equal(session.sp.users[0].cs, "2,1");
      assert.equal(session.sp.users[0].wt, 80);
      assert.equal(session.sp.users.length, 1);
    }
    const sid = (await (await h.open()).json() as any).body.sessionid;
    const screen = await h.post("/v2/screen", { sessionid: sid, action: "getbydeviceid" });
    assert.equal(screen.status, 200);
    assert.deepEqual((await screen.json() as any).body, {
      device: [], user: [{ userid: 17, screens: [
        { id: 2, src: 1, embid: 2, rk: 1 }, { id: 1, src: 1, embid: 1, rk: 2 },
      ] }],
    });
    for (const [path, action, body] of [
      ["/v2/summary", "getforscale", []],
      ["/v2/weather", "getforecast", { series: [] }],
    ] as const) {
      const response = await h.post(path, { sessionid: sid, action });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { status: 0, body });
    }
    // Wire values emitted by the stock WBS05 serializer in offline emulation.
    const group = {
      meastime: Math.floor(Date.now() / 1000) - 60,
      measures: [
        { value: 75250, type: 1, unit: -3 }, { value: 543, type: 16, unit: 0 },
        { value: 1850, type: 8, unit: -2 }, { value: 4200, type: 77, unit: -2 },
        { value: 300, type: 88, unit: -2 }, { value: 5300, type: 76, unit: -2 },
      ],
    };
    const fields = {
      sessionid: sid, action: "batchstore", macaddress: MAC, userid: "17",
      devtype: "1", category: "1", attribstatus: "0",
      measuregrps: JSON.stringify({ measuregrps: [group] }),
    };
    for (let i = 0; i < 2; i++) assert.equal((await h.post("/measure", fields)).status, 200);
    const rows = (await h.db.prepare("SELECT * FROM readings").all<any>()).results;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempts, 2);
    assert.deepEqual(JSON.parse(rows[0].group_json), group);
    const api = await h.api("/api/users/ALX/readings");
    assert.equal(api.status, 200);
    const reading = (await api.json() as any).readings[0];
    assert.equal(reading.weight_kg, 75.25);
    assert.equal(reading.metrics.fat_mass_kg, 18.5);
    assert.equal(reading.metrics.water_mass_kg, 42);
    assert.equal(reading.metrics.bone_mass_kg, 3);
    assert.equal(reading.metrics.muscle_mass_kg, 53);
    // The next sync uses the latest recognition weight and current user edits.
    await h.db.prepare("UPDATE users SET short_name='NEW',height_cm=182 WHERE id=17").run();
    const updated = (await (await h.open()).json() as any).body.sp.users[0];
    assert.equal(updated.sn, "NEW");
    assert.equal(updated.ht, 1.82);
    assert.equal(updated.wt, 75.25);
    assert.equal((await h.post("/session", { sessionid: sid, action: "delete" })).status, 200);
  } finally {
    h.cleanup();
  }
});

test("WBS05 session and screen endpoint serve a person's screen choice", async () => {
  const h = await harness("WBS05");
  try {
    await h.db
        .prepare("UPDATE scale_users SET screens='16,6,1' WHERE scale_id=? AND user_id=17")
        .bind(h.scaleId)
        .run();
    const session = (await (await h.open()).json() as any).body;
    assert.deepEqual(session.sp.users.map((u: any) => [u.id, u.cs]), [[17, "2,16,6,1"]]);
    const screen = await h.post("/v2/screen", { sessionid: session.sessionid, action: "getbydeviceid" });
    assert.equal(screen.status, 200);
    assert.deepEqual((await screen.json() as any).body, {
      device: [], user: [{ userid: 17, screens: [
          { id: 2, src: 1, embid: 2, rk: 1 }, { id: 16, src: 1, embid: 16, rk: 2 },
          { id: 6, src: 1, embid: 6, rk: 3 }, { id: 1, src: 1, embid: 1, rk: 4 },
        ] }],
    });
  } finally {
    h.cleanup();
  }
});

test("Body+ session sends the setup settings from its captured profile, or none when they are unusable", async () => {
  const capture = (ind: unknown) =>
    JSON.stringify({ format: "WBS06-Withings-readonly-baseline-v1", ind });
  for (const [label, document, expected] of [
    ["valid capture", capture({ imt: 1, f: 2, g: 98123 }), { imt: 1, f: 2, g: 98123 }],
    ["capture without gravity", capture({ imt: 1, f: 0 }), null],
    ["zero gravity", capture({ imt: 1, f: 0, g: 0 }), null],
    ["implausible gravity", capture({ imt: 1, f: 0, g: 96000 }), null],
    ["fractional imt", capture({ imt: 1.5, f: 0, g: 98067 }), null],
    ["unreadable capture", "{", null],
  ] as const) for (const model of ["WBS05", "WBS05S"]) {
    const h = await harness(model);
    try {
      await h.db
        .prepare(
          "INSERT INTO reviewed_captures(scale_id,digest,document,captured_at) VALUES(?,?,?,?)",
        )
        .bind(h.scaleId, "digest", document, 1)
        .run();
      const session = (await (await h.open()).json() as any).body;
      assert.deepEqual(
        session.ind,
        { stp: 0, fm: 3, ws: 0, tmp: 11, w: 1, ...(expected ?? {}) },
        `${model} ${label}`,
      );
    } finally {
      h.cleanup();
    }
  }
});

test("models without setup settings send none of imt, f or g even with a capture", async () => {
  const document = JSON.stringify({ ind: { imt: 1, f: 0, g: 98097 } });
  for (const model of ["WBS13"]) {
    const h = await harness(model);
    try {
      await h.db
        .prepare(
          "INSERT INTO reviewed_captures(scale_id,digest,document,captured_at) VALUES(?,?,?,?)",
        )
        .bind(h.scaleId, "digest", document, 1)
        .run();
      const session = (await (await h.open()).json() as any).body;
      for (const key of ["imt", "f", "g"])
        assert.equal(key in session.ind, false, `${model} ${key}`);
    } finally {
      h.cleanup();
    }
  }
});

test("assigning a WBS13 reading updates recognition on the next session without older or non-weight groups rolling it back", async () => {
  const h = await harness();
  try {
    const t = Math.floor(Date.now() / 1000) - 120;
    const session = ((await (await h.open()).json()) as any).body.sessionid;
    const send = async (
      meastime: number,
      value: number,
      type = 1,
      user = "",
    ) => {
      const response = await h.post("/measure", {
        action: "batchstore",
        sessionid: session,
        macaddress: MAC,
        devtype: "1",
        category: "1",
        ...(user ? { userid: user } : {}),
        measuregrps: JSON.stringify({
          measuregrps: [
            {
              meastime,
              measures: [{ value, type, unit: type === 1 ? -3 : 0 }],
            },
          ],
        }),
      });
      assert.equal(response.status, 200);
      return (await h.db
        .prepare("SELECT MAX(id) AS id FROM readings")
        .first<any>())!.id;
    };
    const reference = () =>
      h.db
        .prepare(
          "SELECT reference_weight_kg,reference_weight_at FROM users WHERE id=17",
        )
        .first<any>();
    const assigned = async (id: number, user = "17") => {
      const response = await h.web(
        `/readings/${id}/assign`,
        new URLSearchParams({ user_id: user }),
      );
      assert.equal(response.status, 303);
      return response;
    };
    const id = await send(t, 64321);
    assert.equal((await reference()).reference_weight_kg, 80); // Unassigned does not teach anyone.
    await assigned(id);
    assert.deepEqual(
      { ...(await reference()) },
      {
        reference_weight_kg: 64.321,
        reference_weight_at: t,
      },
    );
    let profile = ((await (await h.open()).json()) as any).body.sp.users[0];
    assert.equal(profile.wt, 64.321);
    assert.equal(profile.cr, t);
    for (const [time, value, type] of [
      [t - 60, 30000, 1], // Historical assignment.
      [t + 1, 75, 11], // Heart-rate-only group.
      [0, 90000, 1], // Unusable device clock.
      [t + 3600, 90000, 1], // Future device clock.
      [t + 2, 900000, 1], // Outside the user-profile weight range.
    ])
      await assigned(await send(time, value, type));
    assert.deepEqual(
      { ...(await reference()) },
      {
        reference_weight_kg: 64.321,
        reference_weight_at: t,
      },
    );
    await send(t + 3, 65000, 1, "17"); // Recognised uploads learn too.
    profile = ((await (await h.open()).json()) as any).body.sp.users[0];
    assert.equal(profile.wt, 65);
    assert.equal(profile.cr, t + 3);
    await send(t - 10, 50000, 1, "17"); // Old upload retry cannot replace it.
    const wrongUser = await assigned(id, "18");
    assert.match(wrongUser.headers.get("Location")!, /already/);
    assert.equal(
      (await h.db
        .prepare("SELECT reference_weight_kg FROM users WHERE id=18")
        .first<any>())!.reference_weight_kg,
      70,
    );
    // Previously assigned readings in an upgraded household are learned without
    // reassigning or re-uploading them; only the learning metadata is absent.
    await h.db
      .prepare(
        "UPDATE users SET reference_weight_at=NULL,reference_weight_kg=80 WHERE id=17",
      )
      .run();
    profile = ((await (await h.open()).json()) as any).body.sp.users[0];
    assert.equal(profile.wt, 65);
    assert.equal(profile.cr, t + 3);
    const rollbackId = await send(t + 4, 66000);
    await h.db
      .prepare(
        "CREATE TRIGGER fail_reference BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT,'test storage failure'); END",
      )
      .run();
    await assigned(rollbackId);
    assert.equal(
      (await h.db
        .prepare("SELECT user_id FROM readings WHERE id=?")
        .bind(rollbackId)
        .first<any>())!.user_id,
      null,
    );
    assert.equal((await reference()).reference_weight_kg, 65);
    await h.db.prepare("DROP TRIGGER fail_reference").run();
  } finally {
    h.cleanup();
  }
});

test("dashboard metric form submissions preserve other users' current selections", async () => {
  const h = await harness();
  try {
    const sessionid = ((await (await h.open()).json()) as any).body.sessionid;
    for (const userid of ["17", "18"]) {
      assert.equal(
        (
          await h.post("/measure", {
            action: "batchstore",
            sessionid,
            macaddress: MAC,
            userid,
            devtype: "1",
            category: "1",
            measuregrps: JSON.stringify({
              measuregrps: [
                {
                  meastime: Math.floor(Date.now() / 1000) - 60,
                  measures: [
                    { type: 1, value: 80000, unit: -3 },
                    { type: 8, value: 2000, unit: -2 },
                    { type: 11, value: 72, unit: 0 },
                  ],
                },
              ],
            }),
          })
        ).status,
        200,
      );
    }
    let html = await (await h.web("/")).text();
    // Submit the actual rendered hidden fields and changed selector, as a GET
    // form does with either auto-submit or the Show button (no JS required).
    const choose = async (name: string, value: string) => {
      const form = [
        ...html.matchAll(
          /<form method="get" class="metric-picker">([\s\S]*?)<\/form>/g,
        ),
      ]
        .map((m) => m[1])
        .find((s) => s.includes(`<select name="${name}"`));
      assert.ok(form);
      assert.match(form, new RegExp(`<option value="${value}"(?: selected)?>`));
      const fields = new URLSearchParams(
        [
          ...form.matchAll(
            /<input type="hidden" name="([^"]+)" value="([^"]*)">/g,
          ),
        ].map((m) => [m[1], m[2]]),
      );
      fields.append(name, value);
      assert.equal(fields.getAll(name).length, 1);
      html = await (await h.web(`/?${fields}`)).text();
      return fields;
    };
    await choose("metric_17", "11");
    const second = await choose("metric_18", "8");
    assert.equal(second.get("metric_17"), "11");
    assert.match(html, /72 bpm/);
    assert.match(html, /20\.00 kg/);
    const third = await choose("metric_17", "1");
    assert.equal(third.get("metric_18"), "8");
    assert.match(html, /80\.00 kg/);
    assert.match(html, /20\.00 kg/);
  } finally {
    h.cleanup();
  }
});

test("WBS13 authenticates, receives its local roster every session and stores mixed measurement groups atomically", async () => {
  const h = await harness();
  try {
    for (let repeat = 0; repeat < 2; repeat++) {
      const response = await h.open();
      assert.equal(response.status, 200);
      const session = ((await response.json()) as any).body;
      assert.equal(session.sp.users[0].id, 17);
      assert.equal(session.sp.users[0].cs, "2,1,3");
      assert.equal(session.sp.users[0].wt, 80);
      assert.deepEqual(session.ind, { stp: 0, fm: 0, ws: 0 });
    }
    const session = ((await (await h.open()).json()) as any).body.sessionid;
    const common = { sessionid: session };
    for (const [path, action, extra, body] of [
      ["/v2/summary", "getforscale", {}, []],
      ["/v2/measure", "getlastupdate", { objects: "devices" }, { devices: [] }],
      [
        "/v2/feature",
        "getbydevice",
        {},
        { device_features: [], user_features: [] },
      ],
      ["/v2/screen", "getcontentbydeviceid", {}, { user_screens: [] }],
    ] as const) {
      const r = await h.post(path, { ...common, action, ...extra });
      assert.equal(r.status, 200);
      assert.deepEqual(((await r.json()) as any).body, body);
    }
    const screen = await h.post("/v2/screen", {
      ...common,
      action: "getbydeviceid",
    });
    assert.deepEqual(
      ((await screen.json()) as any).body.user[0].screens.map(
        (s: any) => s.embid,
      ),
      [2, 1, 3],
    );
    const timestamp = Math.floor(Date.now() / 1000) - 60;
    const groups = [
      {
        meastime: timestamp,
        algo: 218300672,
        source_note: { sensor: "synthetic" },
        measures: [
          { value: 80000, type: 1, unit: -3 },
          { value: 2000, type: 8, unit: -2, position: 6 },
          { value: 6000, type: 5, unit: -2, position: 6 },
          { value: 4000, type: 77, unit: -2, position: 6 },
          { value: 300, type: 88, unit: -2, position: 6 },
          { value: 5700, type: 76, unit: -2, position: 6 },
          { value: 35, type: 170, unit: -1, position: 6 },
          { value: 1800, type: 226, unit: 0, position: 6 },
          { value: 42, type: 227, unit: 0, position: 6 },
          { value: 500, type: 189, unit: 0, position: 6, quality: "test" },
        ],
      },
      { meastime: timestamp, measures: [{ value: 72, type: 11, unit: 0 }] },
    ];
    const fields = {
      ...common,
      action: "batchstore",
      macaddress: MAC,
      userid: "17",
      devtype: "1",
      category: "1",
      attribstatus: "0",
      measuregrps: JSON.stringify({ measuregrps: groups }),
    };
    for (let i = 0; i < 2; i++)
      assert.equal((await h.post("/measure", fields)).status, 200);
    const saved = (
      await h.db.prepare("SELECT * FROM readings ORDER BY id").all<any>()
    ).results;
    assert.equal(saved.length, 2);
    assert.equal(saved[1].weight_value, null);
    assert.equal(saved[1].weight_unit, null);
    assert.deepEqual(JSON.parse(saved[0].group_json), groups[0]);
    assert.equal(saved[0].attempts, 2);
    assert.equal(JSON.parse(saved[0].measures_json).at(-1).quality, "test");
    const all = (await (await h.api("/api/users/ALX/readings")).json()) as any;
    assert.equal(all.readings.length, 2);
    assert.equal(all.readings[0].metrics.heart_rate_bpm, 72);
    assert.equal(all.readings[0].weight_kg, null);
    assert.equal(all.readings[1].metrics.fat_mass_kg, 20);
    assert.equal(all.readings[1].group.algo, 218300672);
    assert.equal(all.readings[1].measures.at(-1).type, 189);
    assert.equal(
      all.available_metrics.some((m: any) => m.type === 189),
      false,
    );
    const first = (await (
      await h.api("/api/users/17/readings?limit=1")
    ).json()) as any;
    const second = (await (
      await h.api(`/api/users/17/readings?limit=1&cursor=${first.next_cursor}`)
    ).json()) as any;
    assert.equal(first.readings[0].id, saved[1].id);
    assert.equal(second.readings[0].id, saved[0].id);
    assert.equal(second.next_cursor, null);
    const weights = (await (
      await h.api("/api/users/17/weights")
    ).json()) as any;
    assert.equal(weights.readings.length, 1);
    assert.equal(weights.readings[0].weight_kg, 80);
    let health = (await (
      await h.api("/api/users/17/health-sync/next")
    ).json()) as any;
    assert.equal(health.reading.id, saved[0].id);
    assert.equal(
      (
        await h.api(
          `/api/users/17/health-sync/ack?reading_id=${saved[1].id}`,
          "POST",
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await h.api(
          `/api/users/17/health-sync/ack?reading_id=${saved[0].id}`,
          "POST",
        )
      ).status,
      200,
    );
    health = (await (
      await h.api("/api/users/17/health-sync/next")
    ).json()) as any;
    assert.equal(health.reading, null);
    const html = await (await h.web("/")).text();
    assert.match(html, /80\.00 kg/);
    assert.match(html, />Heart Rate</);
    assert.doesNotMatch(html, /<select name="metric_18"/); // Sam has no new metric.
    const heart = await (await h.web("/?metric_17=11")).text();
    assert.match(heart, /72 bpm/);
    assert.doesNotMatch(heart, /0\.00 kg/);
    assert.match(await (await h.web("/readings?metric=8")).text(), /20\.00 kg/);
    // More recent weight-only rows must not hide previously received metrics.
    for (let i = 0; i < 12; i++)
      await h.post("/measure", {
        ...fields,
        measuregrps: JSON.stringify({
          measuregrps: [
            {
              meastime: timestamp + i + 1,
              algo: 0,
              measures: [{ value: 81000 + i, type: 1, unit: -3 }],
            },
          ],
        }),
      });
    assert.match(await (await h.web("/?metric_17=11")).text(), /72 bpm/);
    assert.match(await (await h.web("/readings")).text(), />Heart Rate</);
    assert.doesNotMatch(
      await (await h.web("/users/18/readings")).text(),
      />Heart Rate</,
    );
    assert.equal(
      (await h.post("/session", { ...common, action: "delete" })).status,
      200,
    );
    assert.equal((await h.post("/measure", fields)).status, 403);
    // Raw groups and nullable weights survive portable backup, including receipts.
    const backup = await exportBackup(h.db);
    for (const bad of [
      "broken JSON",
      "{}",
      '[{"type":11,"value":72,"unit":100}]',
    ]) {
      const invalid = structuredClone(backup);
      invalid.sections.readings[1].measures_json = bad;
      await assert.rejects(stageBackup(h.db, JSON.stringify(invalid), "admin"));
    }
    const invalidGroup = structuredClone(backup);
    invalidGroup.sections.readings[0].group_json =
      '{"meastime":0,"measures":[]}';
    await assert.rejects(
      stageBackup(h.db, JSON.stringify(invalidGroup), "admin"),
      /Invalid stored measurement group/,
    );
    const restored = new LocalSqlite(join(h.dir, "restored.db"));
    try {
      const stage = await stageBackup(
        restored.asD1(),
        JSON.stringify(backup),
        "admin",
      );
      await commitBackup(
        restored.asD1(),
        stage.id,
        stage.digest,
        "admin",
        "replace",
        false,
      );
      assert.equal(
        (
          await restored
            .prepare("SELECT group_json FROM readings WHERE id=?")
            .bind(saved[0].id)
            .first<any>()
        ).group_json,
        saved[0].group_json,
      );
      assert.equal(
        (
          await restored
            .prepare("SELECT weight_value FROM readings WHERE id=?")
            .bind(saved[1].id)
            .first<any>()
        ).weight_value,
        null,
      );
      assert.equal(
        (
          await restored
            .prepare("SELECT COUNT(*) AS n FROM health_sync_receipts")
            .first<any>()
        ).n,
        1,
      );
    } finally {
      restored.close();
    }
  } finally {
    h.cleanup();
  }
});

test("weight-only retries retain the legacy digest; metadata cannot overwrite group identity and failed batches are not acknowledged", async () => {
  const h = await harness();
  try {
    const sid = ((await (await h.open()).json()) as any).body.sessionid;
    const base = {
      action: "batchstore",
      sessionid: sid,
      macaddress: MAC,
      userid: "17",
      devtype: "1",
      category: "1",
    };
    const group = {
      meastime: Math.floor(Date.now() / 1000) - 60,
      measures: [{ value: 80000, type: 1, unit: -3 }],
    };
    const send = (groups: unknown[]) =>
      h.post("/measure", {
        ...base,
        measuregrps: JSON.stringify({ measuregrps: groups }),
      });
    assert.equal((await send([group])).status, 200);
    assert.equal((await send([{ ...group, algo: 0 }])).status, 200);
    assert.equal(
      (await h.db.prepare("SELECT COUNT(*) AS n FROM readings").first<any>())!
        .n,
      1,
    );
    const metadata = {
      mac: "fake",
      index: 0,
      candidate_ids: [],
      note: "same metadata",
    };
    assert.equal(
      (
        await send([
          { ...group, ...metadata },
          { ...group, ...metadata },
        ])
      ).status,
      200,
    );
    assert.equal(
      (await h.db.prepare("SELECT COUNT(*) AS n FROM readings").first<any>())!
        .n,
      3,
    );
    const before = (await h.db
      .prepare("SELECT COUNT(*) AS n FROM readings")
      .first<any>())!.n;
    assert.equal(
      (
        await send([
          group,
          {
            meastime: group.meastime,
            measures: [{ type: 11, value: 72, unit: 100 }],
          },
        ])
      ).status,
      400,
    );
    assert.equal(
      (await h.db.prepare("SELECT COUNT(*) AS n FROM readings").first<any>())!
        .n,
      before,
    );
    const db = h.env.DB;
    h.env.DB = {
      prepare: db.prepare.bind(db),
      batch: async () => {
        throw new Error("disk failure");
      },
    } as unknown as D1Database;
    await assert.rejects(
      send([{ ...group, meastime: group.meastime + 20 }]),
      /disk failure/,
    );
  } finally {
    h.cleanup();
  }
});

test("vascular age 0 is no reading, other zero values stay", () => {
  const row = {
    weight_value: null,
    measures_json: JSON.stringify([
      { type: 91, value: 600, unit: -2 },
      { type: 155, value: 0, unit: 0 },
      { type: 170, value: 0, unit: -1 },
    ]),
  };
  assert.deepEqual(namedMetrics(row), {
    pulse_wave_velocity_mps: 6,
    visceral_fat_index: 0,
  });
  assert.equal(hasValue({ type: 155, value: 0 }), false);
  assert.equal(hasValue({ type: 155, value: 30 }), true);
  assert.equal(hasValue({ type: 170, value: 0 }), true);
});
