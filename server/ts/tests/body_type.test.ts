import test from "node:test";
import assert from "node:assert/strict";
import { bodyTypeMask, bodyTypeOf } from "../body_type.ts";
import { commitBackup, exportBackup, stageBackup } from "../backup.ts";
import { roster } from "../scale_api.ts";
import { adminBrowser, browser, household } from "./helpers_accounts.ts";

const PROFILE = {
  name: "Jane",
  short_name: "JAN",
  height_cm: "170",
  age_years: "30",
  sex: "1",
  reference_weight_kg: "70",
  scales: "1",
};

/** The shared household on a scale whose import lists Jane and a person who
 * was skipped; Bob was added in YOW. */
async function bodyTypeHousehold(model = "WBS04") {
  const home = await household();
  const { db } = home;
  await db
    .prepare(
      "UPDATE scales SET model=?,settings_ready=1,roster_snapshot=? WHERE id=1",
    )
    .bind(
      model,
      JSON.stringify([
        { id: 1, sn: "JAN", fn: "Jane", cs: "11,3,1", fm: 131 },
        { id: 18, sn: "SKP", fn: "Skipped", cs: "11,1", fm: 131 },
      ]),
    )
    .run();
  await db
    .prepare(
      "INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,1,1),(1,2,2)",
    )
    .run();
  return {
    ...home,
    /** `fm` per person, as the scale receives it. */
    sent: async (id = 1) => {
      const scale = await db.prepare("SELECT * FROM scales WHERE id=?").bind(id).first();
      const users = (await roster({ DB: db }, scale as any)) as any[];
      return Object.fromEntries(users.map((u) => [u.id, u.fm]));
    },
    stored: async (id = 1) =>
      (
        await db
          .prepare("SELECT body_type FROM users WHERE id=?")
          .bind(id)
          .first<{ body_type: string | null }>()
      )?.body_type,
  };
}

test("a body type replaces only the method in the low seven bits", () => {
  assert.equal(bodyTypeMask(131, "athlete"), 132);
  assert.equal(bodyTypeMask(131, "standard"), 131);
  assert.equal(bodyTypeMask(132, "standard"), 131);
  assert.equal(bodyTypeMask(3, "athlete"), 4);
  assert.equal(bodyTypeMask(undefined, "athlete"), 4);
  for (const [fm, type] of [[131, "standard"], [132, "athlete"], [4, "athlete"], [133, "standard"], [undefined, "standard"]])
    assert.equal(bodyTypeOf(fm), type);
});

test("the scale gets the chosen body type; without one it keeps its value", async () => {
  const h = await bodyTypeHousehold();
  try {
    assert.deepEqual(await h.sent(), { 1: 131, 2: 131, 18: 131 });
    const admin = await adminBrowser(h.env);
    const page = await (await admin.call("/users")).text();
    assert.match(page, /<select name="body_type"><option value="standard" selected>/);
    // Saving what the form shows stores nothing.
    await admin.post("/users/1", { ...PROFILE, body_type: "standard" }, "/users");
    assert.equal(await h.stored(), null);
    assert.match(page, /Bathroom uses it to calculate body fat/);

    // Without the field, as in an older open page, nothing changes.
    await admin.post("/users/1", { ...PROFILE, body_type: "athlete" }, "/users");
    assert.equal(await h.stored(), "athlete");
    await admin.post("/users/1", PROFILE, "/users");
    assert.equal(await h.stored(), "athlete");
    assert.deepEqual(await h.sent(), { 1: 132, 2: 131, 18: 131 });
    assert.equal(
      (await h.db
        .prepare("SELECT roster_enabled FROM scales WHERE id=1")
        .first<{ roster_enabled: number }>())?.roster_enabled,
      1,
    );

    await admin.post("/users/1", { ...PROFILE, body_type: "bodybuilder" }, "/users");
    assert.equal(await h.stored(), "athlete");
    await admin.post("/users/1", { ...PROFILE, body_type: "standard" }, "/users");
    assert.equal(await h.stored(), "standard");
    assert.equal((await h.sent())[1], 131);

    await admin.post(
      "/users",
      { ...PROFILE, name: "Ann", short_name: "ANN", body_type: "athlete" },
      "/users",
    );
    const added = await h.db
      .prepare("SELECT id FROM users WHERE short_name='ANN'")
      .first<{ id: number }>();
    assert.equal((await h.sent())[added!.id], 132);
  } finally {
    h.close();
  }
});

test("an athlete from the import shows as one and can be set to standard", async () => {
  const h = await bodyTypeHousehold();
  try {
    await h.db
      .prepare("UPDATE scales SET roster_snapshot=replace(roster_snapshot,'131','132')")
      .run();
    const admin = await adminBrowser(h.env);
    for (const path of ["/users", "/account"])
      assert.match(
        (await (await admin.call(path)).text()).split('<dialog id="edit-user-1"')[1],
        /<option value="athlete" selected>/,
      );
    await admin.post("/users/1", { ...PROFILE, body_type: "athlete" }, "/users");
    assert.equal((await h.sent())[1], 132);
    await admin.post("/users/1", { ...PROFILE, body_type: "standard" }, "/users");
    assert.equal((await h.sent())[1], 131);
  } finally {
    h.close();
  }
});

test("with two scales, saving what the form shows makes both agree", async () => {
  const h = await bodyTypeHousehold();
  const { db } = h;
  try {
    // Imported as an athlete on scale 1 and as standard on scale 2.
    await db
      .prepare(
        "INSERT INTO scales(id,label,model,mac,secret,settings_ready,roster_snapshot) SELECT 2,'Hall',model,'020000000002',secret,1,roster_snapshot FROM scales WHERE id=1",
      )
      .run();
    await db
      .prepare("UPDATE scales SET roster_snapshot=replace(roster_snapshot,'131','132') WHERE id=1")
      .run();
    await db.prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(2,1,1)").run();
    const admin = await adminBrowser(h.env);
    const shown = async () =>
      /name="body_type">.*?value="(\w+)" selected/.exec(
        (await (await admin.call("/users")).text()).split('<dialog id="edit-user-1"')[1],
      )![1];
    assert.deepEqual([(await h.sent(1))[1], (await h.sent(2))[1]], [132, 131]);
    assert.equal(await shown(), "athlete");
    await admin.post("/users/1", { ...PROFILE, scales: ["1", "2"], body_type: "athlete" }, "/users");
    assert.deepEqual([(await h.sent(1))[1], (await h.sent(2))[1]], [132, 132]);

    // On scale 2 only, the import for scale 1 does not count, and going back to
    // scale 1 keeps the standard the form showed.
    await db.prepare("UPDATE users SET body_type=NULL").run();
    await db.prepare("DELETE FROM scale_users WHERE scale_id=1 AND user_id=1").run();
    assert.equal(await shown(), "standard");
    await admin.post("/users/1", { ...PROFILE, scales: ["1", "2"], body_type: "standard" }, "/users");
    assert.deepEqual([(await h.sent(1))[1], (await h.sent(2))[1]], [131, 131]);
  } finally {
    h.close();
  }
});

test("people set their own body type on the account page", async () => {
  const h = await bodyTypeHousehold();
  try {
    const admin = await adminBrowser(h.env);
    await admin.post(
      "/accounts",
      { username: "jane", password: "jane-password-1", role: "user" },
      "/admin",
    );
    const jane = browser(h.env);
    await jane.login("jane", "jane-password-1");
    assert.match(await (await jane.call("/account")).text(), /name="body_type"/);
    const { scales: _, ...profile } = PROFILE;
    await jane.post("/users/1", { ...profile, purpose: "profile", body_type: "athlete" });
    assert.equal(await h.stored(), "athlete");
    assert.equal((await h.sent())[1], 132);

    // A refused body type leaves the rest of the profile alone, too.
    await jane.post("/users/1", {
      ...profile,
      name: "Janet",
      purpose: "profile",
      body_type: "bodybuilder",
    });
    const kept = await h.db
      .prepare("SELECT name,body_type FROM users WHERE id=1")
      .first();
    assert.deepEqual({ ...kept }, { name: "Jane", body_type: "athlete" });
  } finally {
    h.close();
  }
});

test("the account page offers it only to people on a scale that uses it", async () => {
  const h = await bodyTypeHousehold();
  try {
    const admin = await adminBrowser(h.env);
    await h.db.prepare("DELETE FROM scale_users WHERE user_id=2").run();
    const page = await (await admin.call("/account")).text();
    const dialog = (id: number) =>
      page.split(`<dialog id="edit-user-${id}"`)[1].split("</dialog>")[0];
    assert.match(dialog(1), /name="body_type"/);
    assert.doesNotMatch(dialog(2), /name="body_type"/);
  } finally {
    h.close();
  }
});

test("a Body+ gets the body type with its local users", async () => {
  for (const model of ["WBS05", "WBS05S"]) {
    const h = await bodyTypeHousehold(model);
    try {
      // A stored import is not used here, so it must not show either.
      await h.db
        .prepare("UPDATE scales SET roster_snapshot=replace(roster_snapshot,'131','132')")
        .run();
      assert.deepEqual(await h.sent(), { 1: 3, 2: 3 });
      const admin = await adminBrowser(h.env);
      assert.doesNotMatch(
        await (await admin.call("/users")).text(),
        /value="athlete" selected/,
      );
      await admin.post("/users/1", { ...PROFILE, body_type: "athlete" }, "/users");
      assert.deepEqual(await h.sent(), { 1: 4, 2: 3 });
    } finally {
      h.close();
    }
  }
});

test("other models neither offer nor send a body type", async () => {
  const h = await bodyTypeHousehold("WBS06");
  try {
    await h.db.prepare("UPDATE users SET body_type='athlete'").run();
    assert.deepEqual(await h.sent(), { 1: 131, 2: 3, 18: 131 });
    const admin = await adminBrowser(h.env);
    for (const path of ["/users", "/account"])
      assert.doesNotMatch(await (await admin.call(path)).text(), /name="body_type"/);
  } finally {
    h.close();
  }
});

test("the body type survives backup and restore; older backups have none", async () => {
  const h = await bodyTypeHousehold();
  const restore = async (backup: unknown) => {
    const stage = await stageBackup(h.db, JSON.stringify(backup), "admin");
    await commitBackup(h.db, stage.id, stage.digest, "admin", "replace", false);
  };
  try {
    await h.db.prepare("UPDATE users SET body_type='athlete' WHERE id=1").run();
    const backup = await exportBackup(h.db);
    await h.db.prepare("UPDATE users SET body_type=NULL").run();
    await restore(backup);
    assert.equal(await h.stored(), "athlete");

    const broken = structuredClone(backup);
    (broken.sections.users[0] as any).body_type = "bodybuilder";
    await assert.rejects(
      stageBackup(h.db, JSON.stringify(broken), "admin"),
      /Invalid user profile/,
    );
    const older = structuredClone(backup);
    for (const row of older.sections.users) delete (row as any).body_type;
    await restore(older);
    assert.equal(await h.stored(), null);
  } finally {
    h.close();
  }
});
