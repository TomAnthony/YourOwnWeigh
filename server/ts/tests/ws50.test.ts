import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ws50Composition } from "../ws50_composition.ts";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { exportBackup, stageBackup } from "../backup.ts";

// Synthetic identities; the weigh-in values are the owner's WS-50 reading.
const MAC = "00:11:22:33:44:55";
const SECRET = "0123456789abcdef";
const hash = (nonce: string) =>
  createHash("md5").update(`${MAC}:${SECRET}:${nonce}`).digest("hex");

const male = { height_cm: 180, age: 35.2, sex: 0 };
const weighIn = [
  { value: 78278, type: 1, unit: -3 },
  { value: 520, type: 16, unit: 0 },
];
const measuresFor = (kg: number, ohms: number) => [
  { value: Math.round(kg * 1000), type: 1, unit: -3 },
  { value: ohms, type: 16, unit: 0 },
];

async function harness(model: string) {
  const directory = mkdtempSync(join(tmpdir(), "yow-ws50-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  const db = store.asD1();
  const env: AppEnv = {
    DB: db,
    ALLOW_HTTP_SCALE: true,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "", csrf = "";
  const admin = (path: string, fields?: Record<string, string>) =>
    handleApp(
      new Request(`https://local.test${path}`, {
        method: fields ? "POST" : "GET",
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: fields ? new URLSearchParams({ _csrf: csrf, ...fields }).toString() : undefined,
      }),
      env,
    );
  const token = async (response: Response) =>
    /name="_csrf" value="([a-f0-9]+)"/.exec(await response.text())![1];
  const first = await admin("/setup");
  cookie = first.headers.get("set-cookie")!.split(";")[0];
  csrf = await token(first);
  const setup = await admin("/setup", {
    bootstrap_token: "dummy-test-bootstrap-token", password: "password-123", confirm: "password-123",
  });
  assert.equal(setup.status, 303, setup.headers.get("location") ?? await setup.text());
  cookie = setup.headers.get("set-cookie")!.split(";")[0];
  csrf = await token(await admin("/"));
  // The imported roster carries the scale's own entry for person 17.
  await db
    .prepare("INSERT INTO scales(id,label,model,mac,secret,roster_snapshot) VALUES(1,'Test',?,'001122334455',?,?)")
    .bind(model, SECRET, JSON.stringify([{ id: 17, sn: "TST", ht: 1.8, fm: 3, cs: "2,1,3" }]))
    .run();
  await db
    .prepare("INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(17,'Test Person','TST',180,35.2,0,78,1)")
    .run();
  await db.prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,17,1)").run();
  const post = (path: string, fields: Record<string, string>) =>
    handleApp(
      new Request(`http://scales.test${path}`, { method: "POST", body: new URLSearchParams(fields) }),
      env,
    );
  const open = async () => {
    const once = await post("/once", { action: "get" });
    const nonce = ((await once.json()) as { body: { once: string } }).body.once;
    const response = await post("/session", {
      action: "new", auth: MAC, hash: hash(nonce), mfgid: "262153",
      currentfw: "1023", batterylvl: "63", duration: "300", zreboot: "1",
      trigger: "weather", enrich: "t",
    });
    assert.equal(response.status, 200, await response.clone().text());
    return ((await response.json()) as { body: Record<string, any> }).body;
  };
  const editUser = (fields: Record<string, string> = {}) =>
    admin("/users/17", {
      name: "Test Person", short_name: "TST", height_cm: "180", age_years: "35.2",
      sex: "0", reference_weight_kg: "78", scales: "1", ...fields,
    });
  const cleanup = () => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { db, admin, post, open, editUser, cleanup };
}

// Expected [fat ratio, fat mass, fat-free mass] in 0.001 units come from
// re/bia.py of the firmware analysis, which runs the same routines in single
// precision, so the double-precision port may differ by a few units.
const firmwareVectors: [string, number, number, number, number, number, number, number[]][] = [
  // name, sex, ohms, kg, cm, age, mode, expected
  ["male child", 0, 600, 50.0, 155, 12, 3, [23892, 11946, 38054]],
  ["male 16-year-old blend", 0, 550, 65.0, 170, 16, 3, [16993, 11045, 53955]],
  ["male adult", 0, 480, 85.0, 180, 40, 3, [22421, 19058, 65942]],
  ["male adult mode 5", 0, 520, 78.278, 180, 35.2, 5, [24477, 19160, 59118]],
  ["male adult athlete mode 4", 0, 520, 78.278, 180, 35.2, 4, [12092, 9466, 68812]],
  ["female child", 1, 650, 45.0, 150, 12, 3, [26495, 11923, 33077]],
  ["female 16-year-old blend", 1, 600, 55.0, 162, 16, 3, [23139, 12726, 42274]],
  ["female adult", 1, 560, 60.0, 165, 30, 3, [26661, 15996, 44004]],
  ["female adult athlete mode 4", 1, 560, 60.0, 165, 30, 4, [14546, 8728, 51272]],
  ["female adult mode 5", 1, 560, 60.0, 165, 30, 5, [31661, 18996, 41004]],
  // Off-centre blend ages catch swapped child/adult weights; age 16 is symmetric.
  ["male 15.5-year-old blend", 0, 550, 65.0, 170, 15.5, 3, [18700, 12155, 52845]],
  ["female 16.5-year-old blend", 1, 600, 55.0, 162, 16.5, 3, [22642, 12453, 42547]],
  ["male child mode 5", 0, 600, 50.0, 155, 12, 5, [28892, 14446, 35554]],
  ["male athlete at the 3 % floor", 0, 300, 60.0, 190, 30, 4, [3000, 1800, 58200]],
];

test("WS-50 composition reproduces the owner's scale display for an adult male", () => {
  assert.deepEqual(ws50Composition(weighIn, male, 3), [
    { type: 6, value: 19477, unit: -3, derived: true },
    { type: 8, value: 15246, unit: -3, derived: true },
    { type: 5, value: 63032, unit: -3, derived: true },
  ]);
});

test("WS-50 composition matches the firmware routine in every sex, age and mode branch", () => {
  for (const [name, sex, ohms, kg, cm, age, mode, expected] of firmwareVectors) {
    const derived = ws50Composition(measuresFor(kg, ohms), { height_cm: cm, age, sex }, mode);
    assert.deepEqual(derived.map((m) => m.type), [6, 8, 5], name);
    derived.forEach((item, index) =>
      assert.ok(
        Math.abs(item.value - expected[index]) <= 5,
        `${name}: type ${item.type} is ${item.value}, firmware routine gives ${expected[index]}`,
      ));
  }
});

test("WS-50 composition gives nothing when the scale itself would compute no fat", () => {
  for (const mode of [0, 1, 2, 6])
    assert.deepEqual(ws50Composition(weighIn, male, mode), [], `mode ${mode}`);
  assert.deepEqual(ws50Composition([{ value: 62, type: 11, unit: 0 }], male, 3), []);
  assert.deepEqual(ws50Composition([weighIn[0], { value: 0, type: 16, unit: 0 }], male, 3), []);
});

test("WS-50 session reply carries the roster after a user edit queues it, and WS-30 gets none", async () => {
  const ws50 = await harness("WBS02");
  try {
    assert.equal((await ws50.db.prepare("SELECT roster_enabled FROM scales WHERE id=1").first<any>()).roster_enabled, 0);
    assert.equal((await ws50.editUser({ height_cm: "175" })).status, 303);
    assert.equal((await ws50.db.prepare("SELECT roster_enabled FROM scales WHERE id=1").first<any>()).roster_enabled, 1);
    const session = await ws50.open();
    assert.deepEqual(session.sp.users.map((u: { id: number }) => u.id), [17]);
    assert.equal(session.sp.users[0].ht, 1.75);
    assert.equal(session.sp.users[0].fm, 3);
    const scale = await ws50.db.prepare("SELECT roster_enabled,roster_last_sent_at FROM scales WHERE id=1").first<any>();
    assert.equal(scale.roster_enabled, 0);
    assert.ok(scale.roster_last_sent_at > 0);
    assert.equal((await ws50.open()).sp, undefined);
  } finally { ws50.cleanup(); }
  const ws30 = await harness("WBS03");
  try {
    assert.equal((await ws30.editUser({ height_cm: "175" })).status, 303);
    assert.equal((await ws30.db.prepare("SELECT roster_enabled FROM scales WHERE id=1").first<any>()).roster_enabled, 0);
    assert.equal((await ws30.open()).sp, undefined);
  } finally { ws30.cleanup(); }
});

test("WS-50 scale settings form queues a roster, which the other classic model refuses", async () => {
  const ws50 = await harness("WBS02");
  try {
    const save = await ws50.admin("/scales/1", { purpose: "config", label: "Renamed", roster_enabled: "1" });
    assert.equal(save.status, 303, save.headers.get("location") ?? "");
    const scale = await ws50.db.prepare("SELECT label,roster_enabled FROM scales WHERE id=1").first<any>();
    assert.deepEqual({ ...scale }, { label: "Renamed", roster_enabled: 1 });
    await ws50.admin("/scales/1", { purpose: "config", label: "Again" });
    assert.equal((await ws50.db.prepare("SELECT roster_enabled FROM scales WHERE id=1").first<any>()).roster_enabled, 1);
  } finally { ws50.cleanup(); }
  const ws30 = await harness("WBS03");
  try {
    await ws30.admin("/scales/1", { purpose: "config", label: "Renamed", roster_enabled: "1" });
    const scale = await ws30.db.prepare("SELECT label,roster_enabled FROM scales WHERE id=1").first<any>();
    assert.deepEqual({ ...scale }, { label: "Test", roster_enabled: 0 });
  } finally { ws30.cleanup(); }
});

test("WS-50 upload stores derived composition marked derived, deduplicates on retry and survives backup staging", async () => {
  const h = await harness("WBS02");
  try {
    const sid = (await h.open()).sessionid;
    const timestamp = Math.floor(Date.now() / 1000);
    const fields = {
      action: "batchstore", sessionid: sid, macaddress: MAC, userid: "17",
      devtype: "1", category: "1", attribstatus: "0",
      measuregrps: JSON.stringify({ measuregrps: [{ meastime: timestamp, measures: weighIn }] }),
    };
    for (let attempt = 0; attempt < 2; attempt++)
      assert.equal((await h.post("/measure", fields)).status, 200);
    const rows = (await h.db.prepare("SELECT * FROM readings").all<any>()).results;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempts, 2);
    assert.equal(rows[0].user_id, 17);
    const summary = (measures: any[]) =>
      measures.map((m) => [m.type, m.value, m.derived === true]);
    const expected = [[1, 78278, false], [16, 520, false], [6, 19477, true], [8, 15246, true], [5, 63032, true]];
    assert.deepEqual(summary(JSON.parse(rows[0].measures_json)), expected);
    assert.deepEqual(summary(JSON.parse(rows[0].group_json).measures), expected);
    const backup = await exportBackup(h.db);
    await stageBackup(h.db, JSON.stringify(backup), "admin");
  } finally { h.cleanup(); }
});

test("WS-50 upload stores no derived values for a person whose roster entry has no fat mode", async () => {
  const h = await harness("WBS02");
  try {
    await h.db.prepare("UPDATE scales SET roster_snapshot=?").bind(JSON.stringify([{ id: 17, sn: "TST", fm: 2 }])).run();
    const sid = (await h.open()).sessionid;
    const fields = {
      action: "batchstore", sessionid: sid, macaddress: MAC, userid: "17",
      devtype: "1", category: "1", attribstatus: "0",
      measuregrps: JSON.stringify({ measuregrps: [{ meastime: Math.floor(Date.now() / 1000), measures: weighIn }] }),
    };
    assert.equal((await h.post("/measure", fields)).status, 200);
    const row = (await h.db.prepare("SELECT measures_json FROM readings").first<any>());
    assert.deepEqual(JSON.parse(row.measures_json).map((m: { type: number }) => m.type), [1, 16]);
  } finally { h.cleanup(); }
});
