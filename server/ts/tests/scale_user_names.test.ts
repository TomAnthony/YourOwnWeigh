import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { roster } from "../scale_api.ts";

async function harness() {
  const directory = mkdtempSync(join(tmpdir(), "yow-scale-users-"));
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
  ) => {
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
  const first = await request("/setup");
  cookie = first.headers.get("set-cookie")!.split(";")[0];
  csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await first.text())![1];
  const setup = await post("/setup", {
    bootstrap_token: "dummy-test-bootstrap-token",
    password: "password-123",
    confirm: "password-123",
  });
  cookie = setup.headers.get("set-cookie")!.split(";")[0];
  const dashboard = await request("/");
  csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await dashboard.text())![1];
  await env.DB.prepare(
    "INSERT INTO scales(id,label,model,mac,secret,settings_ready,time_zone) VALUES(1,'Bathroom','WBS06','020000000001','0123456789abcdef',1,'UTC')",
  ).run();
  return {
    env,
    request,
    post,
    csrf,
    db: env.DB,
    cleanup: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function addReading(
  db: D1Database,
  id: number,
  candidateIds: number[],
  timestamp: number,
) {
  await db
    .prepare(
      "INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,weight_value,weight_unit,measures_json,group_json,payload_hash,first_received_at,last_received_at) VALUES(?,1,NULL,'unassigned',?,0,?,71209,-3,?,?,?,?,?)",
    )
    .bind(
      id,
      JSON.stringify(candidateIds),
      timestamp,
      JSON.stringify([{ value: 71209, type: 1, unit: -3 }]),
      JSON.stringify({
        meastime: timestamp,
        measures: [{ value: 71209, type: 1, unit: -3 }],
      }),
      `hash-${id}`,
      timestamp,
      timestamp,
    )
    .run();
}

test("an unassigned reading exposes its scale user ID and can be named locally", async () => {
  const h = await harness();
  try {
    await addReading(h.db, 1, [26954592], 1793937548);
    const page = await (await h.request("/readings")).text();
    assert.match(page, /Scale ID/);
    assert.match(page, /26954592/);
    assert.match(page, /Name Scale User/);

    const named = await h.post("/readings/1/name-scale-user", {
      candidate_id: "26954592",
      name: "Sam",
      short_name: "SAM",
      height_cm: "181",
      birth_date: "1985-01-01",
      sex: "0",
      reference_weight_kg: "71.209",
    });
    assert.equal(named.status, 303);

    const user = await h.db
      .prepare("SELECT id,name,short_name FROM users WHERE id=?")
      .bind(26954592)
      .first<{ id: number; name: string; short_name: string }>();
    assert.deepEqual(user ? { ...user } : null, {
      id: 26954592,
      name: "Sam",
      short_name: "SAM",
    });
    const reading = await h.db
      .prepare("SELECT user_id,attribution FROM readings WHERE id=1")
      .first<{ user_id: number; attribution: string }>();
    assert.equal(reading?.user_id, 26954592);
    assert.equal(reading?.attribution, "manual");
    const membership = await h.db
      .prepare(
        "SELECT COUNT(*) AS count FROM scale_users WHERE scale_id=1 AND user_id=?",
      )
      .bind(26954592)
      .first<{ count: number }>();
    assert.equal(membership?.count, 1);
    const recognition = await h.db
      .prepare(
        "SELECT reference_weight_kg,reference_weight_at FROM users WHERE id=?",
      )
      .bind(26954592)
      .first<{ reference_weight_kg: number; reference_weight_at: number }>();
    assert.equal(recognition?.reference_weight_at, 1793937548);
    assert.equal(
      Math.round(recognition!.reference_weight_kg * 1000) / 1000,
      71.209,
    );
  } finally {
    h.cleanup();
  }
});

test("naming a scale user assigns older readings with the same candidate", async () => {
  const h = await harness();
  try {
    await addReading(h.db, 1, [26954592], 1793937548);
    await addReading(h.db, 2, [26954592], 1793937600);
    await addReading(h.db, 3, [111], 1793937700);
    await addReading(h.db, 4, [26954592, 111], 1793937800);
    assert.equal(
      (
        await h.post("/readings/2/name-scale-user", {
          candidate_id: "26954592",
          name: "Sam",
          short_name: "SAM",
          height_cm: "181",
          age_years: "40",
          sex: "0",
          reference_weight_kg: "71.209",
        })
      ).status,
      303,
    );
    const assigned = await h.db
      .prepare("SELECT id,user_id FROM readings ORDER BY id")
      .all<{ id: number; user_id: number | null }>();
    assert.deepEqual(
      assigned.results.map((row) => ({ ...row })),
      [
        { id: 1, user_id: 26954592 },
        { id: 2, user_id: 26954592 },
        { id: 3, user_id: null },
        { id: 4, user_id: null },
      ],
    );
    const recognition = await h.db
      .prepare(
        "SELECT reference_weight_kg,reference_weight_at FROM users WHERE id=?",
      )
      .bind(26954592)
      .first<{ reference_weight_kg: number; reference_weight_at: number }>();
    assert.equal(recognition?.reference_weight_at, 1793937600);
    assert.equal(
      Math.round(recognition!.reference_weight_kg * 1000) / 1000,
      71.209,
    );
  } finally {
    h.cleanup();
  }
});

test("naming a scale user preserves memberships on other scales", async () => {
  const h = await harness();
  try {
    await h.db
      .prepare(
        "INSERT INTO scales(id,label,model,mac,secret,settings_ready,time_zone) VALUES(2,'Other','WBS06','020000000002','0123456789abcdef',1,'UTC')",
      )
      .run();
    await h.db
      .prepare(
        "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(26954592,'Existing','EXT',170,40,0,70,1)",
      )
      .run();
    await h.db
      .prepare(
        "INSERT INTO scale_users(scale_id,user_id,rank) VALUES(2,26954592,0)",
      )
      .run();
    await addReading(h.db, 1, [26954592], 1793937548);
    assert.equal(
      (
        await h.post("/readings/1/name-scale-user", {
          candidate_id: "26954592",
          name: "Ignored",
          short_name: "IGN",
          height_cm: "181",
          age_years: "40",
          sex: "0",
          reference_weight_kg: "71.209",
        })
      ).status,
      303,
    );
    const memberships = await h.db
      .prepare(
        "SELECT scale_id FROM scale_users WHERE user_id=? ORDER BY scale_id",
      )
      .bind(26954592)
      .all<{ scale_id: number }>();
    assert.deepEqual(
      memberships.results.map((row) => row.scale_id),
      [1, 2],
    );
    const user = await h.db
      .prepare("SELECT name FROM users WHERE id=?")
      .bind(26954592)
      .first<{ name: string }>();
    assert.equal(user?.name, "Existing");
    const reading = await h.db
      .prepare("SELECT user_id FROM readings WHERE id=1")
      .first<{ user_id: number }>();
    assert.equal(reading?.user_id, 26954592);
  } finally {
    h.cleanup();
  }
});

test("naming rejects an unknown candidate and an already assigned reading", async () => {
  const h = await harness();
  try {
    await addReading(h.db, 1, [111], 1793937548);
    const invalid = await h.post("/readings/1/name-scale-user", {
      candidate_id: "222",
      name: "Sam",
      short_name: "SAM",
      height_cm: "181",
      age_years: "40",
      sex: "0",
      reference_weight_kg: "71.209",
    });
    assert.equal(invalid.status, 303);
    assert.match(
      decodeURIComponent(
        (invalid.headers.get("location") ?? "").replace(/\+/g, " "),
      ),
      /Choose a scale user from this reading/,
    );
    assert.equal(
      (
        await h.db.prepare("SELECT COUNT(*) AS count FROM users").first<{
          count: number;
        }>()
      )?.count,
      0,
    );

    assert.equal(
      (
        await h.post("/readings/1/name-scale-user", {
          candidate_id: "111",
          name: "Sam",
          short_name: "SAM",
          height_cm: "181",
          age_years: "40",
          sex: "0",
          reference_weight_kg: "71.209",
        })
      ).status,
      303,
    );
    const again = await h.post("/readings/1/name-scale-user", {
      candidate_id: "111",
      name: "Sam",
      short_name: "SAM",
      height_cm: "181",
      age_years: "40",
      sex: "0",
      reference_weight_kg: "71.209",
    });
    assert.equal(again.status, 303);
    assert.match(
      decodeURIComponent(
        (again.headers.get("location") ?? "").replace(/\+/g, " "),
      ),
      /already assigned/,
    );
  } finally {
    h.cleanup();
  }
});

test("naming a person from the scale's roster keeps the scale's entry", async () => {
  const h = await harness();
  try {
    const seed = {
      id: 26954592,
      sn: "SCL",
      fn: "Scale Person",
      ht: 1.8,
      agt: 40,
      sx: 0,
      wt: 70,
      fm: 131,
      cr: 1700000000,
      att: 0,
      cs: "2,1,3,12",
    };
    await h.db
      .prepare(
        "UPDATE scales SET model='WBS04',roster_snapshot=?,roster_last_sent_at=1 WHERE id=1",
      )
      .bind(JSON.stringify([seed]))
      .run();
    await addReading(h.db, 1, [26954592], 1793937548);
    const named = await h.post("/readings/1/name-scale-user", {
      candidate_id: "26954592",
      name: "Sam",
      short_name: "SAM",
      height_cm: "181",
      birth_date: "1985-01-01",
      sex: "0",
      reference_weight_kg: "71.209",
    });
    assert.equal(named.status, 303);
    const scale = await h.db
      .prepare("SELECT * FROM scales WHERE id=1")
      .first<Record<string, any>>();
    assert.equal(scale!.roster_enabled, 1);
    // The named person replaces the scale's own entry instead of being added
    // as a new local user, so screens and other scale fields survive.
    const sent = (await roster(h.env, scale as any)) as Array<
      Record<string, any>
    >;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, 26954592);
    assert.equal(sent[0].fn, "Sam");
    assert.equal(sent[0].cs, "2,1,3,12");
    assert.equal(sent[0].fm, 131);
  } finally {
    h.cleanup();
  }
});

const seedPerson = (id: number) => ({
  id,
  sn: "S" + String(id).slice(-2),
  fn: `Seed ${id}`,
  ht: 1.7,
  agt: 40,
  sx: 0,
  wt: 70,
  fm: 3,
  cr: 1700000000,
  att: 0,
  cs: "2,1,3",
});
const samForm = {
  name: "Sam",
  short_name: "SAM",
  height_cm: "181",
  birth_date: "1985-01-01",
  sex: "0",
  reference_weight_kg: "71.209",
};

test("naming a seed on a full scale replaces it instead of adding a ninth person", async () => {
  const h = await harness();
  try {
    const seeds = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008];
    await h.db
      .prepare("UPDATE scales SET roster_snapshot=? WHERE id=1")
      .bind(JSON.stringify(seeds.map(seedPerson)))
      .run();
    await addReading(h.db, 1, [1001], 1793937548);
    const named = await h.post("/readings/1/name-scale-user", {
      candidate_id: "1001",
      ...samForm,
    });
    assert.equal(named.status, 303);
    const user = await h.db
      .prepare("SELECT name FROM users WHERE id=1001")
      .first<{ name: string }>();
    assert.equal(user?.name, "Sam");
  } finally {
    h.cleanup();
  }
});

test("naming a seed keeps it on every scale whose roster lists it", async () => {
  const h = await harness();
  try {
    const seeds = JSON.stringify([seedPerson(1001), seedPerson(1002)]);
    await h.db
      .prepare("UPDATE scales SET roster_snapshot=? WHERE id=1")
      .bind(seeds)
      .run();
    await h.db
      .prepare(
        "INSERT INTO scales(id,label,model,mac,secret,settings_ready,time_zone,roster_snapshot) VALUES(2,'Upstairs','WBS06','020000000002','fedcba9876543210',1,'UTC',?)",
      )
      .bind(seeds)
      .run();
    await addReading(h.db, 1, [1001], 1793937548);
    const named = await h.post("/readings/1/name-scale-user", {
      candidate_id: "1001",
      ...samForm,
    });
    assert.equal(named.status, 303);
    const scales = await h.db
      .prepare(
        "SELECT scale_id FROM scale_users WHERE user_id=1001 ORDER BY scale_id",
      )
      .all<{ scale_id: number }>();
    assert.deepEqual(
      scales.results.map((row) => row.scale_id),
      [1, 2],
    );
    const upstairs = await h.db
      .prepare("SELECT * FROM scales WHERE id=2")
      .first<Record<string, any>>();
    const sent = (await roster(h.env, upstairs as any)) as Array<
      Record<string, any>
    >;
    assert.deepEqual(
      sent.map((entry) => entry.id),
      [1001, 1002],
    );
  } finally {
    h.cleanup();
  }
});

test("a retired person's scale ID is not offered for naming", async () => {
  const h = await harness();
  try {
    await h.db
      .prepare(
        "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,active) VALUES(26954592,'Retired','RET',170,40,0,70,1,0)",
      )
      .run();
    await addReading(h.db, 1, [26954592], 1793937548);
    const page = await (await h.request("/readings")).text();
    assert.match(page, /26954592/);
    assert.doesNotMatch(page, /name-scale-user/);
    assert.doesNotMatch(page, /<option value="26954592"/);
  } finally {
    h.cleanup();
  }
});

test("naming an existing person does not restore a scale they were removed from", async () => {
  const h = await harness();
  try {
    await h.db
      .prepare(
        "INSERT INTO scales(id,label,model,mac,secret,settings_ready,time_zone,roster_snapshot) VALUES(2,'Upstairs','WBS06','020000000002','fedcba9876543210',1,'UTC',?)",
      )
      .bind(JSON.stringify([seedPerson(1001)]))
      .run();
    await h.db
      .prepare(
        "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(1001,'Sam','SAM',181,40,0,71,1)",
      )
      .run();
    await addReading(h.db, 1, [1001], 1793937548);
    const named = await h.post("/readings/1/name-scale-user", {
      candidate_id: "1001",
      ...samForm,
    });
    assert.equal(named.status, 303);
    const scales = await h.db
      .prepare(
        "SELECT scale_id FROM scale_users WHERE user_id=1001 ORDER BY scale_id",
      )
      .all<{ scale_id: number }>();
    assert.deepEqual(
      scales.results.map((row) => row.scale_id),
      [1],
    );
  } finally {
    h.cleanup();
  }
});

test("next to a retired person, unknown IDs and active people stay available", async () => {
  const h = await harness();
  try {
    await h.db
      .prepare(
        "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,active) VALUES(1001,'Retired','RET',170,40,0,70,1,0),(1002,'Active','ACT',170,40,0,70,1,1)",
      )
      .run();
    await addReading(h.db, 1, [1001, 1003], 1793937548);
    const page = await (await h.request("/readings")).text();
    assert.match(page, /name-scale-user/);
    assert.match(page, /name="candidate_id" value="1003"/);
    assert.doesNotMatch(page, /value="1001"/);
    assert.match(page, /<option value="1002"/);
  } finally {
    h.cleanup();
  }
});

test("two active people cannot share a short name; a retired person's can be reused", async () => {
  const h = await harness();
  try {
    const person = (name: string, short: string) => ({
      name,
      short_name: short,
      height_cm: "175",
      birth_date: "1990-01-01",
      sex: "1",
      reference_weight_kg: "65",
      scales: "1",
    });
    const taken = (response: Response) =>
      assert.match(
        decodeURIComponent(
          (response.headers.get("location") ?? "").replace(/\+/g, " "),
        ),
        /Short name SAM is already used by another person/,
      );
    const count = async (short: string) =>
      (
        await h.db
          .prepare(
            "SELECT COUNT(*) AS count FROM users WHERE UPPER(short_name)=?",
          )
          .bind(short)
          .first<{ count: number }>()
      )?.count;
    const name = async (id: number) =>
      (
        await h.db
          .prepare("SELECT name FROM users WHERE id=?")
          .bind(id)
          .first<{ name: string }>()
      )?.name;
    assert.equal((await h.post("/users", person("Sam", "SAM"))).status, 303);
    taken(await h.post("/users", person("Samuel", "sam")));
    assert.equal(await count("SAM"), 1);
    const sam = (await h.db
      .prepare("SELECT id FROM users WHERE short_name='SAM'")
      .first<{ id: number }>())!.id;

    // Renaming someone else to a taken short name is refused.
    assert.equal((await h.post("/users", person("Alex", "ALX"))).status, 303);
    const alex = (await h.db
      .prepare("SELECT id FROM users WHERE short_name='ALX'")
      .first<{ id: number }>())!.id;
    taken(await h.post(`/users/${alex}`, person("Alex", "SAM")));
    assert.equal(await name(alex), "Alex");

    // An import can bring a second active SAM (stored in lower case). Both
    // stay editable as long as their short name doesn't change.
    await h.db
      .prepare(
        "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(9001,'Imported Sam','sam',180,41,0,75,0)",
      )
      .run();
    assert.equal(
      (await h.post(`/users/${sam}`, person("Sam Smith", "SAM"))).status,
      303,
    );
    assert.equal(await name(sam), "Sam Smith");
    assert.equal(
      (await h.post("/users/9001", person("Sam Import", "SAM"))).status,
      303,
    );
    assert.equal(await name(9001), "Sam Import");

    await addReading(h.db, 1, [26954592], 1793937548);
    taken(
      await h.post("/readings/1/name-scale-user", {
        candidate_id: "26954592",
        ...person("Sammy", "SAM"),
      }),
    );
    assert.equal(
      await h.db.prepare("SELECT id FROM users WHERE id=26954592").first(),
      null,
    );

    // Retired people neither block a short name nor are blocked by one.
    for (const id of [sam, 9001])
      assert.equal(
        (await h.post(`/users/${id}`, { purpose: "retire" })).status,
        303,
      );
    assert.equal((await h.post("/users", person("Samuel", "SAM"))).status, 303);
    assert.equal(
      (await h.post(`/users/${alex}`, { purpose: "retire" })).status,
      303,
    );
    assert.equal(
      (await h.post(`/users/${alex}`, person("Alex", "SAM"))).status,
      303,
    );
    assert.equal(await count("SAM"), 4);
  } finally {
    h.cleanup();
  }
});
