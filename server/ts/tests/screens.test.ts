import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { commitBackup, exportBackup, stageBackup } from "../backup.ts";
import { roster, screenChoices } from "../scale_api.ts";
import {
  chosenScreens,
  screenChoice,
  screenName,
  shownScreens,
} from "../screens.ts";
import { translator } from "../i18n.ts";
import { usersPage } from "../ui.ts";

const SEED = [
  { id: 17, sn: "IMP", fn: "Imported", cs: "11,3,12,6,1", fm: 131 },
  { id: 18, sn: "SKP", fn: "Skipped", cs: "11,6,1", fm: 131 },
];

async function household(model = "WBS04") {
  const dir = mkdtempSync(join(tmpdir(), "yow-screens-"));
  const store = new LocalSqlite(join(dir, "db.sqlite3"));
  const db = store.asD1();
  await db
    .prepare(
      "INSERT INTO scales(id,label,model,mac,secret,roster_snapshot,settings_ready) VALUES(1,'Bathroom',?,'020000000001','0123456789abcdef',?,1)",
    )
    .bind(model, JSON.stringify(SEED))
    .run();
  await db
    .prepare(
      "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(17,'Imported','IMP',170,40,1,60,1)",
    )
    .run();
  await db
    .prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,17,1)")
    .run();
  const scale = async () =>
    (await db.prepare("SELECT * FROM scales WHERE id=1").first()) as any;
  const stored = async () =>
    (
      await db
        .prepare(
          "SELECT screens FROM scale_users WHERE scale_id=1 AND user_id=17",
        )
        .first<{ screens: string | null }>()
    )?.screens;
  return { dir, db, scale, stored };
}

test("a screen choice reorders and hides the optional screens only", () => {
  assert.deepEqual(screenChoice("11,3,12,6,1", null), {
    fixed: 11,
    shown: [3, 12, 6, 1],
    hidden: [],
  });
  assert.deepEqual(screenChoice("11,3,12,6,1", "6,3"), {
    fixed: 11,
    shown: [6, 3],
    hidden: [12, 1],
  });
  // Screens the base list no longer offers are dropped, as are repeats.
  assert.deepEqual(screenChoice("11,3,6", "6,22,6,3")?.shown, [6, 3]);
  // An empty choice hides every optional screen; no base means no choice.
  assert.deepEqual(screenChoice("11,3,6", ""), {
    fixed: 11,
    shown: [],
    hidden: [3, 6],
  });
  assert.equal(screenChoice("", null), null);
  assert.equal(screenChoice("2", "3"), null);
  assert.equal(shownScreens("2", "3,1"), "2");
  assert.throws(() => chosenScreens("2", []), /Invalid screen selection/);
  assert.equal(screenChoice(undefined, "3"), null);

  assert.equal(shownScreens("11,3,12,6,1", "6,3"), "11,6,3");
  assert.equal(shownScreens("11,3,6", ""), "11");
  assert.equal(shownScreens("11,3,6", null), "11,3,6");
  assert.equal(shownScreens("11,3,6", "not a list"), "11,3,6");
  assert.equal(shownScreens(undefined, "3"), undefined);

  assert.equal(chosenScreens("11,3,12", [12, 3]), "12,3");
  assert.equal(chosenScreens("11,3,12", []), "");
  assert.equal(chosenScreens("11,3,12", [3, 12]), null);
  for (const invalid of [[11], [3, 3], [22], [NaN]])
    assert.throws(
      () => chosenScreens("11,3,12", invalid),
      /Invalid screen selection/,
    );

  // The model offer adds screens the base list lacks, after the base ones;
  // without a choice the scale keeps the base list.
  const offer = [3, 12, 18];
  assert.deepEqual(screenChoice("11,6,3", null, offer), {
    fixed: 11,
    shown: [6, 3],
    hidden: [12, 18],
  });
  assert.deepEqual(screenChoice("11,6,3", "18,6", offer), {
    fixed: 11,
    shown: [18, 6],
    hidden: [3, 12],
  });
  assert.equal(shownScreens("11,6,3", "18,6", offer), "11,18,6");
  assert.equal(shownScreens("11,6,3", null, offer), "11,6,3");
  assert.equal(chosenScreens("11,6,3", [6, 3, 18], offer), "6,3,18");
  assert.equal(chosenScreens("11,6,3", [6, 3], offer), null);
  assert.throws(
    () => chosenScreens("11,6,3", [22], offer),
    /Invalid screen selection/,
  );
  // The fixed first screen is never offered, even when the model lists it.
  assert.deepEqual(screenChoice("11,6", null, [11, 6])?.hidden, []);

  assert.equal(screenName(12, translator("de")), "Pulswellengeschwindigkeit");
  assert.equal(screenName(99, translator("de")), "Bildschirm 99");
});

test("the roster applies a person's choice and leaves everyone else alone", async () => {
  const { dir, db, scale, stored } = await household();
  try {
    assert.deepEqual(
      (await roster({ DB: db }, await scale())).map((u: any) => u.cs),
      ["11,3,12,6,1", "11,6,1"],
    );
    await db
      .prepare(
        "UPDATE scale_users SET screens='1,3' WHERE scale_id=1 AND user_id=17",
      )
      .run();
    assert.deepEqual(
      (await roster({ DB: db }, await scale())).map((u: any) => u.cs),
      ["11,1,3", "11,6,1"],
    );
    // Only local users can choose; the skipped seed person is not offered.
    const choices = await screenChoices({ DB: db }, await scale());
    assert.deepEqual([...choices.keys()], [17]);
    assert.deepEqual(choices.get(17), {
      base: "11,3,12,6,1",
      offer: [3, 12, 6, 1, 14, 15, 16, 10, 2, 8, 18],
      choice: {
        fixed: 11,
        shown: [1, 3],
        hidden: [12, 6, 14, 15, 16, 10, 2, 8, 18],
      },
    });
    assert.equal(await stored(), "1,3");

    // Models without the choice ignore a stored one and offer none.
    await db.prepare("UPDATE scales SET model='WBS13' WHERE id=1").run();
    assert.deepEqual(
      (await roster({ DB: db }, await scale())).map((u: any) => u.cs),
      ["2,1,3"],
    );
    assert.equal((await screenChoices({ DB: db }, await scale())).size, 0);
    await db
      .prepare(
        "UPDATE scale_users SET screens='3' WHERE scale_id=1 AND user_id=17",
      )
      .run();
    assert.deepEqual(
      (await roster({ DB: db }, await scale())).map((u: any) => u.cs),
      ["2,1,3"],
    );
    // A scale without a roster to send offers nothing instead of failing.
    await db
      .prepare(
        "UPDATE scales SET model='WBS04',roster_snapshot=NULL WHERE id=1",
      )
      .run();
    assert.equal((await screenChoices({ DB: db }, await scale())).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the user form shows, saves and validates the screen choice", async () => {
  const { dir, db, stored } = await household();
  const env: AppEnv = {
    DB: db,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  let cookie = "";
  let csrf = "";
  const request = (path: string, fields?: Array<[string, string]>) =>
    handleApp(
      new Request(`https://local.test${path}`, {
        method: fields ? "POST" : "GET",
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          "Accept-Language": "de",
          ...(fields
            ? { "Content-Type": "application/x-www-form-urlencoded" }
            : {}),
        },
        body: fields
          ? new URLSearchParams([["_csrf", csrf], ...fields]).toString()
          : undefined,
      }),
      env,
    );
  const profile: Array<[string, string]> = [
    ["name", "Imported"],
    ["short_name", "IMP"],
    ["height_cm", "170"],
    ["age_years", "40"],
    ["sex", "1"],
    ["reference_weight_kg", "60"],
    ["scales", "1"],
  ];
  const token = async (response: Response) =>
    /name="_csrf" value="([a-f0-9]+)"/.exec(await response.text())![1];
  try {
    const first = await request("/setup");
    cookie = first.headers.get("set-cookie")!.split(";")[0];
    csrf = await token(first);
    const setup = await request("/setup", [
      ["bootstrap_token", "dummy-test-bootstrap-token"],
      ["password", "password-123"],
      ["confirm", "password-123"],
    ]);
    cookie = setup.headers.get("set-cookie")!.split(";")[0];

    let page = await (await request("/users")).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(page)![1];
    assert.match(page, /<summary>Bildschirme auf Bathroom<\/summary>/);
    assert.match(
      page,
      /disabled> Gewicht<\/label><span class="hint">Immer zuerst/,
    );
    assert.deepEqual(
      [...page.matchAll(/name="screens_1" value="(\d+)"( checked)?/g)].map(
        (m) => [Number(m[1]), Boolean(m[2])],
      ),
      [
        [3, true],
        [12, true],
        [6, true],
        [1, true],
        // What a Body Cardio offers beyond the imported list.
        [14, false],
        [15, false],
        [16, false],
        [10, false],
        [2, false],
        [8, false],
        [18, false],
      ],
    );
    assert.match(page, /Weitere Bildschirme/);
    assert.match(page, /Gefäßalter/);

    // Checked boxes arrive in display order: body fat first, heart rate off.
    const saved = await request("/users/17", [
      ...profile,
      ["screens_scale", "1"],
      ["screens_1", "1"],
      ["screens_1", "12"],
      ["screens_1", "6"],
    ]);
    assert.equal(saved.status, 303);
    assert.equal(await stored(), "1,12,6");
    page = await (await request("/users")).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(page)![1];
    assert.deepEqual(
      [...page.matchAll(/name="screens_1" value="(\d+)"( checked)?/g)].map(
        (m) => [Number(m[1]), Boolean(m[2])],
      ),
      [
        [1, true],
        [12, true],
        [6, true],
        [3, false],
        [14, false],
        [15, false],
        [16, false],
        [10, false],
        [2, false],
        [8, false],
        [18, false],
      ],
    );

    // A screen the model offers can be added.
    const added = await request("/users/17", [
      ...profile,
      ["screens_scale", "1"],
      ["screens_1", "1"],
      ["screens_1", "12"],
      ["screens_1", "6"],
      ["screens_1", "18"],
    ]);
    assert.equal(added.status, 303);
    assert.equal(await stored(), "1,12,6,18");
    page = await (await request("/users")).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(page)![1];

    // A screen the scale's list does not offer is refused, nothing changes.
    const refused = await request("/users/17", [
      ...profile,
      ["screens_scale", "1"],
      ["screens_1", "22"],
    ]);
    assert.match(
      await (await request(refused.headers.get("location")!)).text(),
      /Ungültige Bildschirmauswahl/,
    );
    assert.equal(await stored(), "1,12,6,18");

    // Saving the profile without the section keeps the choice.
    page = await (await request("/users")).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(page)![1];
    assert.equal((await request("/users/17", profile)).status, 303);
    assert.equal(await stored(), "1,12,6,18");

    // The base order clears the choice again.
    page = await (await request("/users")).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(page)![1];
    await request("/users/17", [
      ...profile,
      ["screens_scale", "1"],
      ...["3", "12", "6", "1"].map((id): [string, string] => ["screens_1", id]),
    ]);
    assert.equal(await stored(), null);

    // The scale's own form rebuilds its memberships; the choice stays.
    await db.prepare("UPDATE scales SET model='WBS13' WHERE id=1").run();
    await db.prepare("UPDATE scale_users SET screens='3'").run();
    page = await (await request("/scales")).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(page)![1];
    const scaleForm = await request("/scales/1", [
      ["purpose", "device_config"],
      ["label", "Bathroom"],
      ["time_zone", "Europe/Berlin"],
      ["user_ids", "17"],
    ]);
    assert.match(scaleForm.headers.get("location") ?? "", /Device\+saved/);
    assert.equal(await stored(), "3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the screen choice survives backup and restore; older backups have none", async () => {
  const { dir, db, stored } = await household();
  const restore = async (backup: unknown) => {
    const stage = await stageBackup(db, JSON.stringify(backup), "admin");
    await commitBackup(db, stage.id, stage.digest, "admin", "replace", false);
  };
  try {
    await db
      .prepare(
        "UPDATE scale_users SET screens='6,3' WHERE scale_id=1 AND user_id=17",
      )
      .run();
    const backup = await exportBackup(db);
    assert.equal((backup.sections.scale_users[0] as any).screens, "6,3");
    await db.prepare("UPDATE scale_users SET screens=NULL").run();
    await restore(backup);
    assert.equal(await stored(), "6,3");

    const older = structuredClone(backup);
    for (const row of older.sections.scale_users) delete (row as any).screens;
    await restore(older);
    assert.equal(await stored(), null);

    const broken = structuredClone(backup);
    (broken.sections.scale_users[0] as any).screens = "six";
    await assert.rejects(
      stageBackup(db, JSON.stringify(broken), "admin"),
      /Invalid screen selection/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Profiles a local roster sends no body-composition screens for.
const WITHOUT_COMPOSITION = [
  ["under 18", "age_years=17"],
  ["over 99", "age_years=100"],
  ["too short", "height_cm=89"],
  ["too tall", "height_cm=250"],
  ["too light", "reference_weight_kg=28"],
  ["too heavy", "reference_weight_kg=271"],
] as const;

test("a local roster keeps the weight-only list for people without body composition, whatever they chose", async () => {
  for (const [label, profile] of WITHOUT_COMPOSITION) {
    const { dir, db, scale, stored } = await household("WBS05");
    const cs = async () =>
      ((await roster({ DB: db }, await scale())) as any[]).map((u) => u.cs);
    try {
      await db.prepare("UPDATE scale_users SET screens='16,1'").run();
      assert.deepEqual(await cs(), ["2,16,1"], label);

      await db.prepare(`UPDATE users SET ${profile}`).run();
      assert.deepEqual(await cs(), ["2"], label);

      // The choice is kept and applies again once the profile qualifies.
      assert.equal(await stored(), "16,1", label);
      await db
        .prepare(
          "UPDATE users SET age_years=40,height_cm=170,reference_weight_kg=60",
        )
        .run();
      assert.deepEqual(await cs(), ["2,16,1"], label);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a local roster offers no screen choice to people without body composition", async () => {
  for (const [label, profile] of WITHOUT_COMPOSITION) {
    const { dir, db, scale } = await household("WBS05");
    const choosers = async () => [
      ...(await screenChoices({ DB: db }, await scale())).keys(),
    ];
    try {
      assert.deepEqual(await choosers(), [17], label);
      await db.prepare(`UPDATE users SET ${profile}`).run();
      assert.deepEqual(await choosers(), [], label);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// The Users page with one person's screen choice on one scale.
const screenEditorPage = (model: string, language: "en" | "de", fixed = 2) =>
  usersPage(
    [{ id: 17, name: "Imported", short_name: "IMP", active: 1 }],
    [{ id: 1, label: "Bathroom", model }],
    new Map([[17, new Set([1])]]),
    "csrf",
    undefined,
    undefined,
    undefined,
    language,
    new Map([[17, new Map([[1, { fixed, shown: [1], hidden: [6] }]])]]),
  );

test("the screen choice warns about losing body composition only on models that need a screen for it", () => {
  const english = /Keep at least one of Body Fat, Body Water, Bone Mass or Muscle Mass\./;
  const german =
    /Lass mindestens einen dieser Bildschirme an: Körperfett, Körperwasser, Knochenmasse oder Muskelmasse\./;
  assert.match(screenEditorPage("WBS05", "en"), english);
  assert.match(screenEditorPage("WBS05", "de"), german);
  // Same editor, no warning.
  assert.match(screenEditorPage("WBS04", "en"), /Screens On Bathroom/);
  assert.doesNotMatch(screenEditorPage("WBS04", "en"), english);
  assert.doesNotMatch(screenEditorPage("WBS04", "de"), german);
});

test("the fixed first screen is labeled after the list, not the model", () => {
  assert.match(
    screenEditorPage("WBS04", "en", 2),
    /disabled> Weight \+ BMI<\/label>/,
  );
  assert.match(
    screenEditorPage("WBS04", "de", 2),
    /disabled> Gewicht \+ BMI<\/label>/,
  );
  assert.match(
    screenEditorPage("WBS04", "en", 11),
    /disabled> Weight<\/label>/,
  );
  assert.match(
    screenEditorPage("WBS04", "de", 11),
    /disabled> Gewicht<\/label>/,
  );
});
