import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, requestLimit, type AppEnv } from "../app.ts";
import { convertExport, exportFiles } from "../withings_import.ts";

const ORIGIN = "https://local.test";
const PASSWORD = "admin-password-123";

const WEIGHT = `Date,Weight (kg),Fat mass (kg),Bone mass (kg),Muscle mass (kg),Hydration (kg),Comments
2024-01-03 07:00:00,80.10,20,3,57,42,
2024-01-02 07:00:00,81,,,,,
`;
// Heart rate 70 s after the first weigh-in, one 20 minutes away, one cuff reading.
const BP = `Date,Heart rate,Systolic,Diastolic,Comments
2024-01-03 07:01:10,63,,,
2024-01-02 07:20:00,58,,,
2024-01-02 07:00:00,80,120,75,
`;
const PWV = `Date,Value,Comments
2024-01-03 07:00:40,7.21,
`;

function csv(name: string, text: string) {
  return new File([text], name, { type: "text/csv" });
}

/** A ZIP with deflated entries; the reader does not check CRCs. */
async function zip(entries: Array<[string, string]>): Promise<File> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const raw = new TextEncoder().encode(text);
    const data = new Uint8Array(
      await new Response(
        new Blob([raw])
          .stream()
          .pipeThrough(new CompressionStream("deflate-raw")),
      ).arrayBuffer(),
    );
    const path = new TextEncoder().encode(name);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, 8, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, path.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(10, 8, true);
    entry.setUint32(20, data.length, true);
    entry.setUint32(24, raw.length, true);
    entry.setUint16(28, path.length, true);
    entry.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), path, data);
    central.push(new Uint8Array(entry.buffer), path);
    offset += 30 + path.length + data.length;
  }
  const size = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new File(
    [...parts, ...central, new Uint8Array(end.buffer)],
    "export.zip",
  );
}

test("an export becomes weigh-ins with nearby heart rate and PWV attached", () => {
  const { groups, notes, pressureRows } = convertExport(
    [
      { name: "weight.csv", text: WEIGHT },
      { name: "bp.csv", text: BP },
      { name: "pwv.csv", text: PWV },
    ],
    "Europe/Berlin",
  );
  assert.equal(pressureRows, 1);
  assert.deepEqual(notes, []);
  assert.deepEqual(groups, [
    {
      meastime: Date.UTC(2024, 0, 2, 6, 0, 0) / 1000,
      measures: [{ type: 1, value: 81, unit: 0 }],
    },
    {
      // 20 minutes from any weigh-in: kept on its own, without a weight.
      meastime: Date.UTC(2024, 0, 2, 6, 20, 0) / 1000,
      measures: [{ type: 11, value: 58, unit: 0 }],
    },
    {
      meastime: Date.UTC(2024, 0, 3, 6, 0, 0) / 1000,
      measures: [
        { type: 1, value: 801, unit: -1 },
        { type: 8, value: 20, unit: 0 },
        { type: 11, value: 63, unit: 0 },
        { type: 76, value: 57, unit: 0 },
        { type: 77, value: 42, unit: 0 },
        { type: 88, value: 3, unit: 0 },
        { type: 91, value: 721, unit: -2 },
      ],
    },
  ]);
});

test("German exports, contradicting rows and bad rows are handled", () => {
  const { groups, notes } = convertExport(
    [
      {
        name: "weight.csv",
        text: `Datum;Gewicht (kg);Fettmasse (kg);Wasseranteil (kg)
03.01.2024 07:00:00;80,1;20;44
03.01.2024 07:00:00;80,4;20;44
04.01.2024 07:00:00;79,9;;43,5
05.01.2024;79,8;;
`,
      },
    ],
    "Europe/Berlin",
  );
  assert.deepEqual(
    groups.map((g) => g.meastime),
    [Date.UTC(2024, 0, 4, 6) / 1000],
  );
  assert.deepEqual(
    groups[0].measures.find((m) => m.type === 77),
    { type: 77, value: 435, unit: -1 },
  );
  assert.deepEqual(
    notes.map((n) => n.reason),
    [
      "Expected a date and time with seconds",
      "Conflicting values at the same time",
    ],
  );
});

test("a ZIP is read from any folder, but only for one person", async () => {
  const files = await exportFiles([
    await zip([
      ["data_JAN_1700000000/weight.csv", WEIGHT],
      ["data_JAN_1700000000/bp.csv", BP],
      ["data_JAN_1700000000/raw_tracker_steps.csv", "ignored"],
    ]),
  ]);
  assert.deepEqual(
    files.map((f) => [f.name, f.text]),
    [
      ["weight.csv", WEIGHT],
      ["bp.csv", BP],
    ],
  );
  // The export folder names the person; loose CSVs do not.
  assert.deepEqual(
    files.map((f) => f.owner),
    ["JAN", "JAN"],
  );
  assert.equal(
    (await exportFiles([csv("weight.csv", WEIGHT)]))[0].owner,
    undefined,
  );
  await assert.rejects(
    exportFiles([
      await zip([
        ["data_JAN_1/weight.csv", WEIGHT],
        ["data_BOB_1/weight.csv", WEIGHT],
      ]),
    ]),
    /more than one person/,
  );
  await assert.rejects(exportFiles([csv("bp.csv", BP)]), /no weight\.csv/);
  // A browser's name for a repeated download still counts.
  assert.deepEqual(
    (await exportFiles([csv("weight (1).csv", WEIGHT)])).map((f) => f.name),
    ["weight.csv"],
  );
  // The Node listener and the app allow export-sized uploads here only.
  assert.ok(requestLimit("/users/1/import") > 30 * 1024 * 1024);
  assert.equal(requestLimit("/users/1"), 256000);
});

async function household() {
  const directory = mkdtempSync(join(tmpdir(), "yow-import-"));
  const store = new LocalSqlite(join(directory, "import.sqlite3"));
  const db = store.asD1();
  const env: AppEnv = {
    DB: db,
    YOW_BOOTSTRAP_TOKEN: "dummy-test-bootstrap-token",
  };
  await db
    .prepare(
      "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at) VALUES(1,'Jane','JAN',170,30,1,70,1),(2,'Bob','BOB',180,40,0,85,1)",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO scales(id,label,model,mac,secret) VALUES(1,'Bathroom','WBS03','020000000003','0123456789abcdef')",
    )
    .run();
  await db
    .prepare(
      "INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,1,0),(1,2,1)",
    )
    .run();
  return {
    env,
    db,
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function browser(env: AppEnv) {
  let cookie = "";
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await handleApp(
      new Request(`${ORIGIN}${path}`, {
        ...init,
        headers: { ...(init.headers as object), Cookie: cookie },
      }),
      env,
    );
    const set = response.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return response;
  };
  const csrf = async (path: string) =>
    /name="_csrf" value="([a-f0-9]+)"/.exec(
      await (await call(path)).text(),
    )![1];
  const post = async (
    path: string,
    fields: Record<string, string | File[]>,
    from: string,
  ) => {
    const form = new FormData();
    form.append("_csrf", await csrf(from));
    for (const [key, value] of Object.entries(fields))
      for (const item of [value].flat()) form.append(key, item);
    return call(path, { method: "POST", body: form });
  };
  return { call, post };
}

async function signIn(env: AppEnv) {
  const admin = browser(env);
  await admin.post(
    "/setup",
    { step: "bootstrap", bootstrap_token: "dummy-test-bootstrap-token" },
    "/setup",
  );
  await admin.post(
    "/setup",
    {
      step: "password",
      username: "owner",
      password: PASSWORD,
      confirm: PASSWORD,
    },
    "/setup",
  );
  return admin;
}

const importId = (html: string) =>
  /name="import_id" value="([^"]+)"/.exec(html)?.[1];
const location = (response: Response) =>
  decodeURIComponent(
    (response.headers.get("location") ?? "").replaceAll("+", " "),
  );

test("a reviewed import adds the history once and counts it as synced", async () => {
  const h = await household();
  try {
    const admin = await signIn(h.env);
    const page = await (await admin.call("/users/1/readings")).text();
    assert.match(page, /data-open-dialog="history-import-dialog"/);
    assert.match(page, /action="\/users\/1\/import"/);
    assert.doesNotMatch(page, /name="health_sync"/);

    const files = [
      csv("weight.csv", WEIGHT),
      csv("bp.csv", BP),
      csv("pwv.csv", PWV),
    ];
    const review = await admin.post(
      "/users/1/import",
      { zone: "Europe/Berlin", files },
      "/users/1/readings",
    );
    assert.equal(review.status, 200);
    const html = await review.text();
    assert.match(html, /New weigh-ins<\/dt><dd>2</);
    assert.doesNotMatch(html, /This export belongs to/);
    assert.match(html, /without a weight<\/dt><dd>1</);
    assert.match(html, /Blood pressure readings skipped<\/dt><dd>1</);
    assert.match(html, /Counted as already in Apple Health/);
    assert.equal(
      (
        await h.db
          .prepare("SELECT COUNT(*) AS n FROM readings")
          .first<{ n: number }>()
      )?.n,
      0,
    );

    // Without a height there is no BMI yet; it still counts as synced, so a
    // height set later does not make the history pending.
    await h.db.prepare("UPDATE users SET height_cm=0 WHERE id=1").run();
    const done = await admin.post(
      "/users/1/import/confirm",
      { import_id: importId(html)! },
      "/users/1/readings",
    );
    assert.match(location(done), /Imported 3 readings/);
    const stored = await h.db
      .prepare(
        "SELECT user_id,scale_id,attribution,weight_value,weight_unit FROM readings ORDER BY meastime",
      )
      .all();
    assert.deepEqual(
      stored.results.map((r) => ({ ...r })),
      [
        {
          user_id: 1,
          scale_id: 1,
          attribution: "import",
          weight_value: 81,
          weight_unit: 0,
        },
        {
          user_id: 1,
          scale_id: 1,
          attribution: "import",
          weight_value: null,
          weight_unit: null,
        },
        {
          user_id: 1,
          scale_id: 1,
          attribution: "import",
          weight_value: 801,
          weight_unit: -1,
        },
      ],
    );
    const receipts = await h.db
      .prepare(
        "SELECT r.weight_value,h.metric FROM health_sync_receipts h JOIN readings r ON r.id=h.reading_id ORDER BY r.meastime,h.metric",
      )
      .all();
    assert.deepEqual(
      receipts.results.map((r) => [r.weight_value, r.metric]),
      [
        [81, "bmi"],
        [81, "weight_kg"],
        [801, "bmi"],
        [801, "fat_free_mass_kg"],
        [801, "fat_ratio_pct"],
        [801, "weight_kg"],
      ],
    );
    assert.equal(
      (
        await h.db
          .prepare("SELECT reference_weight_kg FROM users WHERE id=1")
          .first<{ reference_weight_kg: number }>()
      )?.reference_weight_kg,
      80.1,
    );
    // The preview is used up.
    assert.match(
      location(
        await admin.post(
          "/users/1/import/confirm",
          { import_id: importId(html)! },
          "/users/1/readings",
        ),
      ),
      /preview has expired/,
    );
    // Again, as a ZIP from someone else's export: nothing new, and a warning.
    const again = await admin.post(
      "/users/1/import",
      {
        zone: "Europe/Berlin",
        files: [
          await zip([
            ["data_BOB_1700000000/weight.csv", WEIGHT],
            ["data_BOB_1700000000/bp.csv", BP],
            ["data_BOB_1700000000/pwv.csv", PWV],
          ]),
        ],
      },
      "/users/1/readings",
    );
    const repeat = await again.text();
    assert.match(repeat, /Already in YourOwnWeigh<\/dt><dd>3</);
    assert.match(repeat, /Nothing new to import/);
    assert.match(
      repeat,
      /This export belongs to BOB, but Jane has the short name JAN\./,
    );
    assert.equal(importId(repeat), undefined);
  } finally {
    h.close();
  }
});

test("an earlier reading of the same weigh-in is not imported twice", async () => {
  const h = await household();
  try {
    // From an earlier import a few seconds off, with the same weight.
    await h.db
      .prepare(
        "INSERT INTO readings(scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,time_quality,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at) VALUES(1,1,'device','[1]',0,?,'trusted',8100,-2,'[{\"type\":1,\"value\":8100,\"unit\":-2}]','earlier',1,1)",
      )
      .bind(Date.UTC(2024, 0, 2, 6, 0, 30) / 1000)
      .run();
    const admin = await signIn(h.env);
    const html = await (
      await admin.post(
        "/users/1/import",
        { zone: "Europe/Berlin", files: [csv("weight.csv", WEIGHT)] },
        "/users/1/readings",
      )
    ).text();
    assert.match(html, /New weigh-ins<\/dt><dd>1</);
    assert.match(html, /Already in YourOwnWeigh<\/dt><dd>1</);
  } finally {
    h.close();
  }
});

test("Apple Health users choose whether the history is sent", async () => {
  const h = await household();
  try {
    await h.db
      .prepare(
        "INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,time_quality,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at) VALUES(9,1,1,'device','[1]',0,1793000000,'trusted',70000,-3,'[]','native',1,1)",
      )
      .run();
    await h.db
      .prepare(
        "INSERT INTO health_sync_receipts(user_id,reading_id,metric,synced_at) VALUES(1,9,'weight_kg',1)",
      )
      .run();
    const admin = await signIn(h.env);
    assert.match(
      await (await admin.call("/users/1/readings")).text(),
      /name="health_sync"/,
    );
    const html = await (
      await admin.post(
        "/users/1/import",
        {
          zone: "Europe/Berlin",
          health_sync: "1",
          files: [csv("weight.csv", WEIGHT)],
        },
        "/users/1/readings",
      )
    ).text();
    assert.match(html, /Offered to Apple Health with the next sync/);
    await admin.post(
      "/users/1/import/confirm",
      { import_id: importId(html)! },
      "/users/1/readings",
    );
    assert.equal(
      (
        await h.db
          .prepare("SELECT COUNT(*) AS n FROM health_sync_receipts")
          .first<{ n: number }>()
      )?.n,
      1,
    );
  } finally {
    h.close();
  }
});

test("an account imports only for its own people", async () => {
  const h = await household();
  try {
    const admin = await signIn(h.env);
    await admin.post(
      "/accounts",
      { username: "jane", password: "jane-password-1", role: "user" },
      "/admin",
    );
    const jane = browser(h.env);
    await jane.post(
      "/login",
      { username: "jane", password: "jane-password-1" },
      "/login",
    );
    const files = [csv("weight.csv", WEIGHT)];
    const own = await jane.post(
      "/users/1/import",
      { zone: "UTC", files },
      "/users/1/readings",
    );
    assert.equal(own.status, 200);
    const other = await jane.post(
      "/users/2/import",
      { zone: "UTC", files },
      "/users/1/readings",
    );
    assert.match(location(other), /^\/\?.*Unknown user/);
    assert.match(
      location(
        await jane.post(
          "/users/1/import",
          { zone: "Mars/Olympus", files },
          "/users/1/readings",
        ),
      ),
      /Unknown time zone/,
    );
  } finally {
    h.close();
  }
});
