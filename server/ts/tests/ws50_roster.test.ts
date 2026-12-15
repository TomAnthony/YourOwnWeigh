import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";

// Synthetic identities.
const MAC = "00:11:22:33:44:55";
const SECRET = "0123456789abcdef";
const hash = (nonce: string) =>
  createHash("md5").update(`${MAC}:${SECRET}:${nonce}`).digest("hex");

async function harness(model: string) {
  const directory = mkdtempSync(join(tmpdir(), "yow-ws50-roster-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  const db = store.asD1();
  const env: AppEnv = {
    DB: db,
    ALLOW_HTTP_SCALE: true,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "", csrf = "";
  // Entry pairs allow repeated fields, such as the checked screens.
  const admin = (path: string, fields?: Record<string, string> | [string, string][]) =>
    handleApp(
      new Request(`https://local.test${path}`, {
        method: fields ? "POST" : "GET",
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: fields
          ? new URLSearchParams([["_csrf", csrf], ...(Array.isArray(fields) ? fields : Object.entries(fields))]).toString()
          : undefined,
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
  // The imported roster carries the scale's own entry for person 17, with a
  // short screen list like one a WS-50 owner received from Withings.
  await db
    .prepare("INSERT INTO scales(id,label,model,mac,secret,roster_snapshot) VALUES(1,'Test',?,'001122334455',?,?)")
    .bind(model, SECRET, JSON.stringify([{ id: 17, sn: "TST", ht: 1.8, fm: 3, cs: "11,1,6" }]))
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
  const editUser = (fields: Record<string, string> = {}, extra: [string, string][] = []) =>
    admin("/users/17", [
      ...Object.entries({
        name: "Test Person", short_name: "TST", height_cm: "180", age_years: "35.2",
        sex: "0", reference_weight_kg: "78", scales: "1", ...fields,
      }),
      ...extra,
    ]);
  const cleanup = () => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { db, admin, open, editUser, cleanup };
}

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

test("WS-50 people can turn on screens their Withings import left out, and the scale receives them", async () => {
  const h = await harness("WBS02");
  try {
    const offered = async () =>
      [...(await (await h.admin("/users")).text()).matchAll(/name="screens_1" value="(\d+)"( checked)?/g)]
        .map((m) => [Number(m[1]), Boolean(m[2])]);
    // Weight stays first; the import showed fat and the trend graph.
    assert.deepEqual(await offered(), [
      [1, true], [6, true], [10, false], [3, false], [4, false], [5, false], [8, false],
    ]);
    const saved = await h.editUser({}, [
      ["screens_scale", "1"],
      ...["6", "1", "3", "4", "10"].map((id): [string, string] => ["screens_1", id]),
    ]);
    assert.equal(saved.status, 303, saved.headers.get("location") ?? "");
    assert.equal((await h.db.prepare("SELECT roster_enabled FROM scales WHERE id=1").first<any>()).roster_enabled, 1);
    assert.equal((await h.open()).sp.users[0].cs, "11,6,1,3,4,10");
    assert.deepEqual(await offered(), [
      [6, true], [1, true], [3, true], [4, true], [10, true], [5, false], [8, false],
    ]);
  } finally { h.cleanup(); }
});
