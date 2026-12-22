import test from "node:test";
import assert from "node:assert/strict";
import { commitBackup, exportBackup, stageBackup } from "../backup.ts";
import { handleApp } from "../app.ts";
import { adminBrowser, browser, household, location, ORIGIN, PASSWORD } from "./helpers_accounts.ts";

test("first-run setup creates the first administrator account", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    assert.equal((await admin.call("/")).status, 200);
    const row = await h.db
      .prepare("SELECT username,role FROM accounts")
      .first<{ username: string; role: string }>();
    assert.deepEqual({ ...row }, { username: "owner", role: "admin" });
    const other = browser(h.env);
    assert.match(
      location(await other.login("owner", "wrong-password")),
      /Invalid\+username\+or\+password/,
    );
    assert.equal(location(await other.login("OWNER", PASSWORD)).startsWith("/?"), true);
  } finally {
    h.close();
  }
});

test("the old shared admin password becomes the account admin", async () => {
  const h = await household();
  try {
    const { pbkdf2Sync } = await import("node:crypto");
    const salt = "00".repeat(16);
    const hash = pbkdf2Sync(PASSWORD, Buffer.from(salt, "hex"), 100000, 32, "sha256").toString("hex");
    await h.db
      .prepare("INSERT INTO settings(key,value) VALUES('admin_password',?),('auth_version','1')")
      .bind(`pbkdf2_sha256$100000$${salt}$${hash}`)
      .run();
    const old = browser(h.env);
    assert.equal(location(await old.login("admin", PASSWORD)).startsWith("/?"), true);
    assert.equal(
      await h.db.prepare("SELECT 1 AS x FROM settings WHERE key='admin_password'").first(),
      null,
    );
    assert.equal(
      (await h.db.prepare("SELECT role FROM accounts WHERE username='admin'").first<{ role: string }>())?.role,
      "admin",
    );
  } finally {
    h.close();
  }
});

test("an administrator creates a user account that is linked by name and sees only that person", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    const created = await admin.post(
      "/accounts",
      { username: "jane", password: "jane-password-1", role: "user" },
      "/admin",
    );
    assert.match(location(created), /Account\+created/);
    const links = await h.db.prepare("SELECT user_id FROM account_users").all<{ user_id: number }>();
    assert.deepEqual(links.results.map((r) => r.user_id), [1]);

    const jane = browser(h.env);
    assert.equal(location(await jane.login("jane", "jane-password-1")).startsWith("/?"), true);
    const dashboard = await (await jane.call("/")).text();
    assert.match(dashboard, /Jane/);
    assert.doesNotMatch(dashboard, /Bob/);
    const readings = await (await jane.call("/readings")).text();
    assert.match(readings, /Jane/);
    assert.doesNotMatch(readings, /Bob|82\.0/);
    assert.match(readings, /99\.0/); // unassigned readings are visible
    assert.doesNotMatch(readings, /\/readings\/3\/delete/);
    assert.equal((await jane.call("/users/1/readings")).status, 200);
    assert.equal((await jane.call("/users/2/readings")).status, 404);
    for (const path of ["/users", "/scales", "/admin", "/settings", "/firmware"])
      assert.match(location(await jane.call(path)), /^\/\?notice=Administrator\+access\+required/);
    assert.equal((await jane.call("/api/backup/export")).status, 403);
    assert.equal((await jane.call("/api/devices")).status, 403);
    const nav = await (await jane.call("/")).text();
    assert.doesNotMatch(nav, /href="\/users"|href="\/admin"|href="\/firmware"/);
    assert.match(nav, /href="\/account"/);
  } finally {
    h.close();
  }
});

test("users assign unassigned readings only to their own people and cannot delete them", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    const foreign = await jane.post("/readings/3/assign", { user_id: "2" }, "/readings");
    assert.match(location(foreign), /Unknown\+user/);
    assert.equal(
      (await h.db.prepare("SELECT user_id FROM readings WHERE id=3").first<{ user_id: number | null }>())?.user_id,
      null,
    );
    const deleted = await jane.post("/readings/3/delete", {}, "/readings");
    assert.match(location(deleted), /Administrator\+access\+required/);
    assert.ok(await h.db.prepare("SELECT 1 AS x FROM readings WHERE id=3").first());
    const own = await jane.post("/readings/3/assign", { user_id: "1" }, "/readings");
    assert.match(location(own), /Reading\+assigned/);
  } finally {
    h.close();
  }
});

test("only administrators see or change the webhook; assigning as a user still notifies", async () => {
  const h = await household();
  const HOOK = "http://ha.test/api/webhook/synthetic-id";
  try {
    const sent: any[] = [];
    const tasks: Promise<unknown>[] = [];
    h.env.waitUntil = (task) => void tasks.push(task);
    h.env.webhookFetch = (async (_url: any, init: any) => {
      sent.push(JSON.parse(init.body));
      return new Response("");
    }) as typeof fetch;
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    await admin.post("/settings", { purpose: "webhook", url: HOOK }, "/admin");
    assert.match(await (await admin.call("/admin")).text(), /synthetic-id/);

    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    for (const purpose of ["webhook", "webhook_test"])
      assert.match(
        location(await jane.post("/settings", { purpose, url: "" })),
        /Administrator\+access\+required/,
      );
    for (const path of ["/", "/readings", "/sync", "/account"])
      assert.doesNotMatch(await (await jane.call(path)).text(), /synthetic-id/);
    assert.equal(sent.length, 0);

    await jane.post("/readings/3/assign", { user_id: "1" }, "/readings");
    await Promise.all(tasks);
    assert.deepEqual(sent, [
      { version: 1, event: "reading.assigned", user: { id: 1, name: "Jane", short_name: "JAN" } },
    ]);
  } finally {
    h.close();
  }
});

test("the account page uses the Units setting and Admin page errors stay visible", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/preferences", { weight_unit: "lb", language: "en" }, "/admin");
    const page = await (await admin.call("/account")).text();
    assert.match(page, /name="height_ft"/);
    assert.match(page, /name="reference_weight_lb"/);
    assert.doesNotMatch(page, /name="height_cm"/);

    const wrong = await admin.post(
      "/settings",
      { purpose: "sync_password", current_admin: "not-the-password" },
      "/admin",
    );
    assert.match(location(wrong), /^\/admin\?notice=Current\+admin\+password\+is\+incorrect/);
  } finally {
    h.close();
  }
});

test("users edit the profile of their own people only", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    const profile = {
      name: "Jane D.",
      short_name: "JAN",
      height_cm: "171",
      birth_date: "",
      age_years: "31",
      sex: "1",
      reference_weight_kg: "69",
    };
    assert.equal((await jane.post("/users/1", profile)).status, 303);
    assert.equal(
      (await h.db.prepare("SELECT name,height_cm FROM users WHERE id=1").first<{ name: string; height_cm: number }>())?.name,
      "Jane D.",
    );
    // Short names stay unique here too: Bob already has BOB.
    const taken = await jane.post("/users/1", { ...profile, short_name: "BOB" });
    assert.match(location(taken), /BOB/);
    assert.equal(
      (await h.db.prepare("SELECT short_name FROM users WHERE id=1").first<{ short_name: string }>())?.short_name,
      "JAN",
    );
    assert.equal((await jane.post("/users/2", { ...profile, name: "Mallory" })).status, 404);
    assert.equal(
      (await h.db.prepare("SELECT name FROM users WHERE id=2").first<{ name: string }>())?.name,
      "Bob",
    );
    const retire = await jane.post("/users/1", { ...profile, purpose: "retire" });
    assert.equal(retire.status, 303);
    assert.equal(
      (await h.db.prepare("SELECT active FROM users WHERE id=1").first<{ active: number }>())?.active,
      1,
    );
  } finally {
    h.close();
  }
});

test("an administrator editing a profile on the account page keeps scales and own password", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await h.db.prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,1,0)").run();
    const page = await (await admin.call("/account")).text();
    assert.match(page, /name="purpose" value="profile"/);
    const saved = await admin.post("/users/1", {
      purpose: "profile",
      name: "Jane D.",
      short_name: "JAN",
      height_cm: "171",
      birth_date: "",
      age_years: "31",
      sex: "1",
      reference_weight_kg: "69",
    });
    assert.match(location(saved), /^\/account/);
    assert.equal(
      (await h.db.prepare("SELECT name FROM users WHERE id=1").first<{ name: string }>())?.name,
      "Jane D.",
    );
    assert.ok(await h.db.prepare("SELECT 1 AS x FROM scale_users WHERE scale_id=1 AND user_id=1").first());
    // An error returns to the page the form is on; the Users page keeps its own.
    const wrong = { name: "Jane D.", short_name: "JAN", height_cm: "abc", age_years: "31", sex: "1" };
    assert.match(location(await admin.post("/users/1", { ...wrong, purpose: "profile" })), /^\/account\?/);
    assert.match(location(await admin.post("/users/1", wrong)), /^\/users\?/);
    // The own password changes on the account page only, so this session stays.
    const own = (await h.db.prepare("SELECT id FROM accounts WHERE username='owner'").first<{ id: number }>())!.id;
    assert.doesNotMatch(
      await (await admin.call("/admin")).text(),
      new RegExp(`action="/accounts/${own}" method="post">[^]*?name="password"[^]*?</form>`),
    );
    await admin.post(`/accounts/${own}`, { password: "another-password-1" }, "/admin");
    assert.equal((await admin.call("/admin")).status, 200);
  } finally {
    h.close();
  }
});

test("administrators cannot demote, block or delete their own account", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    const own = (await h.db.prepare("SELECT id FROM accounts").first<{ id: number }>())!.id;
    for (const [path, fields] of [
      [`/accounts/${own}/delete`, {}],
      [`/accounts/${own}`, { role: "user", disabled: "1" }],
    ] as const) {
      const response = await admin.post(path, fields, "/admin");
      assert.match(location(response), /^\/admin/);
    }
    assert.deepEqual(
      { ...(await h.db.prepare("SELECT role,disabled FROM accounts WHERE id=?").bind(own).first()) },
      { role: "admin", disabled: 0 },
    );
    // A second administrator can be created, edited and removed again.
    await admin.post("/accounts", { username: "second", password: "second-pass-1", role: "admin" }, "/admin");
    const second = (await h.db.prepare("SELECT id FROM accounts WHERE username='second'").first<{ id: number }>())!.id;
    assert.match(location(await admin.post(`/accounts/${second}/delete`, {}, "/admin")), /Account\+deleted/);
    assert.equal((await h.db.prepare("SELECT COUNT(*) AS c FROM accounts").first<{ c: number }>())?.c, 1);
  } finally {
    h.close();
  }
});

test("a disabled account cannot sign in and its sessions end", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    assert.equal((await jane.call("/")).status, 200);
    const id = (await h.db.prepare("SELECT id FROM accounts WHERE username='jane'").first<{ id: number }>())!.id;
    await admin.post(`/accounts/${id}`, { role: "user", disabled: "1" }, "/admin");
    assert.equal(location(await jane.call("/")), "/login");
    assert.match(location(await browser(h.env).login("jane", "jane-password-1")), /Invalid\+username/);
  } finally {
    h.close();
  }
});

test("the Sync API follows the account: own people only, administrators and reader see everyone", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const get = (path: string, user: string, password: string) =>
      handleApp(
        new Request(`${ORIGIN}${path}`, {
          headers: { Authorization: `Basic ${btoa(`${user}:${password}`)}` },
        }),
        h.env,
      );
    assert.equal((await get("/api/users/1/weights", "jane", "jane-password-1")).status, 200);
    assert.equal((await get("/api/users/2/weights", "jane", "jane-password-1")).status, 404);
    assert.equal((await get("/api/users/1/weights", "jane", "wrong-password")).status, 401);
    assert.equal((await get("/api/users/2/weights", "owner", PASSWORD)).status, 200);
    // Legacy name with the shared admin password keeps whole-household access.
    assert.equal((await get("/api/users/2/weights", "reader", PASSWORD)).status, 200);
    assert.equal((await get("/api/users/1/weights", "reader", "jane-password-1")).status, 401);
    // The people list follows the same scope.
    const people = async (user: string, password: string) =>
      ((await (await get("/api/users", user, password)).json()) as { users: { id: number }[] }).users.map((u) => u.id);
    assert.deepEqual(await people("jane", "jane-password-1"), [1]);
    assert.deepEqual(await people("owner", PASSWORD), [1, 2]);
    assert.equal((await get("/api/users", "jane", "wrong-password")).status, 401);
  } finally {
    h.close();
  }
});

test("the scales list reports firmware, battery and last sync, limited to the account's people", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    await h.db.prepare("UPDATE scales SET firmware_version=1181,battery_level=73,last_session_at=1793000000 WHERE id=1").run();
    await h.db
      .prepare("INSERT INTO scales(id,label,model,mac,secret) VALUES(2,'Hallway','WBS04','020000000004','fedcba9876543210')")
      .run();
    await h.db.prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,1,0),(1,2,1),(2,2,0)").run();
    const get = (user: string, password: string) =>
      handleApp(
        new Request(`${ORIGIN}/api/scales`, {
          headers: { Authorization: `Basic ${btoa(`${user}:${password}`)}` },
        }),
        h.env,
      );
    const bathroom = { id: 1, name: "Bathroom", model: "WBS03", model_name: "WS-30", firmware_version: 1181, battery_pct: 73, last_sync_at: "2026-10-26T07:33:20.000Z" };
    const hallway = { id: 2, name: "Hallway", model: "WBS04", model_name: "Body Cardio", firmware_version: null, battery_pct: null, last_sync_at: null };
    // The exact shape: no MAC address, secret or other settings.
    assert.deepEqual(await (await get("reader", PASSWORD)).json(), { scales: [bathroom, hallway] });
    assert.deepEqual(await (await get("owner", PASSWORD)).json(), { scales: [bathroom, hallway] });
    assert.deepEqual(await (await get("jane", "jane-password-1")).json(), { scales: [bathroom] });
    await h.db.prepare("DELETE FROM account_users").run();
    assert.deepEqual(await (await get("jane", "jane-password-1")).json(), { scales: [] });
    assert.equal((await get("jane", "wrong-password")).status, 401);
    // A browser session alone does not open the Sync API.
    assert.equal((await admin.call("/api/scales")).status, 401);
  } finally {
    h.close();
  }
});

test("the dashboard names scales whenever the household has several, for every role", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    assert.doesNotMatch(await (await jane.call("/")).text(), /<td>Bathroom<\/td>/);
    // Jane moved to the second scale; her older reading came from the first.
    await h.db
      .prepare(
        "INSERT INTO scales(id,label,model,mac,secret) VALUES(2,'Guest','WBS03','020000000004','0123456789abcdef')",
      )
      .run();
    await h.db.prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(2,1,0)").run();
    assert.match(await (await jane.call("/")).text(), /<td>Bathroom<\/td>/);
  } finally {
    h.close();
  }
});

test("the Sync page names the password that fits the account", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    const own = await (await jane.call("/sync")).text();
    assert.match(own, /curl --user jane /);
    assert.match(own, /can only read the users linked to it/);
    assert.match(own, /needs a separate Sync API password/);
    assert.doesNotMatch(own, /admin password/i);
    assert.doesNotMatch(own, /An administrator can read every user/);
    const all = await (await admin.call("/sync")).text();
    assert.match(all, /curl --user owner /);
    assert.match(all, /works with the username reader/);
    assert.match(all, /can read every user/);
    // The example stays one shell word for any valid username.
    await admin.post("/accounts", { username: "o'brien&co", password: "brien-password-1", role: "user" }, "/admin");
    const brien = browser(h.env);
    assert.match(location(await brien.login("o'brien&co", "brien-password-1")), /Signed\+in/);
    const quoted = (await (await brien.call("/sync")).text()).replaceAll("&#39;", "'").replaceAll("&amp;", "&");
    assert.ok(quoted.includes(String.raw`curl --user 'o'\''brien&co' `));
    // Without linked people there is nothing this account could add itself.
    assert.match(quoted, /No people are linked to your account yet/);
    assert.doesNotMatch(quoted, /Add a user first/);
    const empty = await (await brien.call("/")).text();
    assert.match(empty, /No people are linked to your account yet/);
    assert.doesNotMatch(empty, /href="\/firmware"/);
  } finally {
    h.close();
  }
});

test("changing the own password signs out the other sessions of that account only", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const first = browser(h.env);
    const second = browser(h.env);
    await first.login("jane", "jane-password-1");
    await second.login("jane", "jane-password-1");
    const changed = await first.post("/account", {
      current: "jane-password-1",
      new: "jane-password-2",
      confirm: "jane-password-2",
    });
    assert.match(location(changed), /^\/account/);
    assert.equal((await first.call("/")).status, 200);
    assert.equal(location(await second.call("/")), "/login");
    assert.equal((await admin.call("/")).status, 200);
    assert.match(
      location(
        await first.post("/account", { current: "nope-nope-1", new: "jane-password-3", confirm: "jane-password-3" }),
      ),
      /Current\+password\+is\+incorrect/,
    );
  } finally {
    h.close();
  }
});

test("a backup carries the accounts and their people, restoring access replaces them", async () => {
  const source = await household();
  const target = await household();
  try {
    const admin = await adminBrowser(source.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const backup = await exportBackup(source.db);
    const entry = backup.accessSettings.find((r) => r.key === "accounts");
    assert.ok(entry);
    assert.equal(JSON.parse(String(entry.value)).length, 2);
    // The target already has an unrelated account that restoring access drops.
    await adminBrowser(target.env);
    const preview = await stageBackup(target.db, JSON.stringify(backup), "admin");
    assert.equal(preview.hasAccess, true);
    await commitBackup(target.db, preview.id, preview.digest, "admin", "replace", true);
    const names = await target.db.prepare("SELECT username FROM accounts ORDER BY username").all<{ username: string }>();
    assert.deepEqual(names.results.map((r) => r.username), ["jane", "owner"]);
    assert.deepEqual(
      (await target.db.prepare("SELECT user_id FROM account_users").all<{ user_id: number }>()).results.map((r) => r.user_id),
      [1],
    );
    assert.equal(
      await target.db.prepare("SELECT 1 AS x FROM settings WHERE key='accounts'").first(),
      null,
    );
    const jane = browser(target.env);
    assert.equal(location(await jane.login("jane", "jane-password-1")).startsWith("/?"), true);
    const broken = structuredClone(backup);
    broken.accessSettings = broken.accessSettings.map((r) =>
      r.key === "accounts" ? { ...r, value: JSON.stringify([{ username: "x", role: "root" }]) } : r,
    );
    await assert.rejects(stageBackup(target.db, JSON.stringify(broken), "admin"), /Invalid access settings/);
    // Restoring access must leave an administrator who can sign in.
    const noAdmin = structuredClone(backup);
    noAdmin.accessSettings = noAdmin.accessSettings.map((r) =>
      r.key === "accounts"
        ? { ...r, value: JSON.stringify(JSON.parse(String(r.value)).filter((a: { role: string }) => a.role !== "admin")) }
        : r,
    );
    await assert.rejects(stageBackup(target.db, JSON.stringify(noAdmin), "admin"), /Invalid access settings/);
  } finally {
    source.close();
    target.close();
  }
});

test("replacing the household without restoring access keeps the accounts' people", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    for (const username of ["jane", "bob"])
      await admin.post("/accounts", { username, password: "some-password-1", role: "user" }, "/admin");
    const links = async () =>
      (
        await h.db
          .prepare("SELECT a.username,l.user_id FROM account_users l JOIN accounts a ON a.id=l.account_id ORDER BY l.user_id")
          .all<{ username: string; user_id: number }>()
      ).results.map((r) => `${r.username}:${r.user_id}`);
    assert.deepEqual(await links(), ["jane:1", "bob:2"]);
    const backup = await exportBackup(h.db);
    const replace = async (data: unknown) => {
      const preview = await stageBackup(h.db, JSON.stringify(data), "admin");
      await commitBackup(h.db, preview.id, preview.digest, "admin", "replace", false);
    };
    await replace(backup);
    assert.deepEqual(await links(), ["jane:1", "bob:2"]);
    // In another household's backup the same ID can be a different person.
    const other = structuredClone(backup);
    other.sections.users = other.sections.users.map((u) =>
      u.id === 2 ? { ...u, name: "Someone Else", short_name: "SOM" } : u,
    );
    await replace(other);
    assert.deepEqual(await links(), ["jane:1"]);
    assert.equal(
      await h.db.prepare("SELECT 1 AS x FROM backup_staging_rows").first(),
      null,
    );
  } finally {
    h.close();
  }
});

test("merging with restored access never links an account to someone else with the same ID", async () => {
  const source = await household();
  const target = await household();
  try {
    const admin = await adminBrowser(source.env);
    // Names differ only in an umlaut's case: two accounts for the database.
    for (const username of ["jane", "jürgen", "JÜRGEN"])
      assert.match(
        location(await admin.post("/accounts", { username, password: "some-password-1", role: "user" }, "/admin")),
        /Account\+(created|saved)/,
      );
    await source.db
      .prepare("INSERT OR IGNORE INTO account_users(account_id,user_id) SELECT id,2 FROM accounts WHERE username='jane'")
      .run();
    await target.db.prepare("UPDATE users SET name='Someone Else',short_name='SOM' WHERE id=1").run();
    const preview = await stageBackup(target.db, JSON.stringify(await exportBackup(source.db)), "admin");
    await commitBackup(target.db, preview.id, preview.digest, "admin", "merge", true);
    assert.deepEqual(
      (
        await target.db
          .prepare("SELECT a.username,l.user_id FROM account_users l JOIN accounts a ON a.id=l.account_id")
          .all<{ username: string; user_id: number }>()
      ).results.map((r) => `${r.username}:${r.user_id}`),
      ["jane:2"],
    );
  } finally {
    source.close();
    target.close();
  }
});

test("the Sync API reads UTF-8 names and hides a short name shared with someone else", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    const password = "pässwort-€-123";
    await admin.post("/accounts", { username: "jürgen", password, role: "user" }, "/admin");
    await h.db
      .prepare("INSERT INTO account_users(account_id,user_id) SELECT id,1 FROM accounts WHERE username='jürgen'")
      .run();
    // Only an import can bring a second active JAN.
    await h.db.prepare("UPDATE users SET short_name='JAN' WHERE id=2").run();
    const get = (credentials: Buffer, person: string) =>
      handleApp(
        new Request(`${ORIGIN}/api/users/${person}/readings`, {
          headers: { Authorization: `Basic ${credentials.toString("base64")}` },
        }),
        h.env,
      );
    const own = Buffer.from(`jürgen:${password}`, "utf8");
    assert.equal((await get(own, "JAN")).status, 200);
    assert.equal((await get(own, "1")).status, 200);
    assert.equal((await get(own, "2")).status, 404);
    assert.equal((await get(Buffer.from(`owner:${PASSWORD}`), "JAN")).status, 409);
    await admin.post("/accounts", { username: "käthe", password: "latin1-pässwort", role: "admin", see_all: "1" }, "/admin");
    assert.equal((await get(Buffer.from("käthe:latin1-pässwort", "latin1"), "1")).status, 200);
  } finally {
    h.close();
  }
});

test("accounts rename themselves; names stay unique", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post("/accounts", { username: "jane", password: "jane-password-1", role: "user" }, "/admin");
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    assert.match(
      location(await jane.post("/account", { purpose: "username", username: "Owner" })),
      /Username\+is\+already\+taken/,
    );
    assert.match(
      location(await jane.post("/account", { purpose: "username", username: "jane.d" })),
      /Username\+changed/,
    );
    assert.equal((await jane.call("/")).status, 200);
    assert.equal(
      location(await browser(h.env).login("jane.d", "jane-password-1")).startsWith("/?"),
      true,
    );
    assert.match(location(await browser(h.env).login("jane", "jane-password-1")), /Invalid\+username/);
  } finally {
    h.close();
  }
});

test("an administrator who narrows their own view only sees the chosen people, yet keeps admin rights", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    const own = (await h.db.prepare("SELECT id FROM accounts").first<{ id: number }>())!.id;
    // Without the "see all" box and with Jane selected, the views follow.
    const saved = await admin.post(`/accounts/${own}`, { people: "1" }, "/admin");
    assert.match(location(saved), /Account\+saved/);
    const dashboard = await (await admin.call("/")).text();
    assert.match(dashboard, /Jane/);
    assert.doesNotMatch(dashboard, /Bob/);
    assert.equal((await admin.call("/users/1/readings")).status, 200);
    // A person's own page stays open to administrators.
    assert.equal((await admin.call("/users/2/readings")).status, 200);
    const readings = await (await admin.call("/readings")).text();
    assert.doesNotMatch(readings, /82\.0/);
    // Management pages still list everyone, and admin actions are not narrowed.
    assert.match(await (await admin.call("/users")).text(), /Bob/);
    assert.equal((await admin.call("/admin")).status, 200);
    const assigned = await admin.post("/readings/3/assign", { user_id: "2" }, "/readings");
    assert.match(location(assigned), /Reading\+assigned/);
    // The Sync API follows the same choice.
    const get = (path: string) =>
      handleApp(
        new Request(`${ORIGIN}${path}`, {
          headers: { Authorization: `Basic ${btoa(`owner:${PASSWORD}`)}` },
        }),
        h.env,
      );
    assert.equal((await get("/api/users/1/weights")).status, 200);
    assert.equal((await get("/api/users/2/weights")).status, 404);
    // Ticking "see all" again restores the full view.
    await admin.post(`/accounts/${own}`, { see_all: "1" }, "/admin");
    assert.match(await (await admin.call("/")).text(), /Bob/);
    assert.equal((await get("/api/users/2/weights")).status, 200);
  } finally {
    h.close();
  }
});

test("the readings page keeps the person column while a retired person's readings are listed", async () => {
  const h = await household();
  try {
    const admin = await adminBrowser(h.env);
    await h.db.prepare("DELETE FROM readings WHERE id=3").run();
    await h.db.prepare("UPDATE users SET active=0 WHERE id=2").run();
    const both = await (await admin.call("/readings")).text();
    assert.match(both, /href="\/users\/1\/readings">Jane</);
    assert.match(both, /href="\/users\/2\/readings">Bob</);
    // Only one person at all: the column says nothing.
    await h.db.prepare("DELETE FROM readings WHERE user_id=2").run();
    await h.db.prepare("DELETE FROM users WHERE id=2").run();
    assert.doesNotMatch(await (await admin.call("/readings")).text(), /href="\/users\/1\/readings"/);
  } finally {
    h.close();
  }
});
