import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { LocalSqlite } from "../sqlite.ts";

test(
  "a waiting local opener rechecks the schema and preserves groups written after another opener migrates",
  { timeout: 15000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "yow-concurrent-migration-"));
    const path = join(dir, "household.db");
    const old = new DatabaseSync(path);
    for (const file of [
      "0002_scale_core.sql",
      "0003_admin_sessions.sql",
      "0004_health_sync.sql",
      "0005_integrated_setup.sql",
      "0006_firmware_observations.sql",
      "0007_diagnostic_retention.sql",
    ])
      old.exec(
        readFileSync(
          new URL(`../../migrations/${file}`, import.meta.url),
          "utf8",
        ),
      );
    old.exec(`
    INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at)
      VALUES(17,'Alex','ALX',180,40,0,80,1700000000);
    INSERT INTO scales(id,label,model,mac,secret)
      VALUES(1,'Test','WBS13','020000000013','0123456789abcdef');
    INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,
      meastime,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at)
      VALUES(1,1,17,'device','[17]',0,1700000000,80000,-3,'[]','old',1700000000,1700000000);
    INSERT INTO health_sync_receipts VALUES(17,1,1700000001);
  `);
    old.close();

    // Pause a separate opener immediately before it obtains the writer lock.
    // With the old ordering it has already seen group_json missing at this point.
    // Let another opener migrate and save real group metadata, then resume it.
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const waiting = new Worker(
      `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const exec = DatabaseSync.prototype.exec;
    let paused = false;
    DatabaseSync.prototype.exec = function(sql) {
      if (!paused && sql === 'BEGIN IMMEDIATE') {
        paused = true;
        parentPort.postMessage('before-lock');
        if (Atomics.wait(new Int32Array(workerData.signal), 0, 0, 10000) === 'timed-out')
          throw new Error('Migration test barrier timed out');
      }
      return exec.call(this, sql);
    };
    (async () => {
      const { LocalSqlite } = await import(workerData.module);
      const store = new LocalSqlite(workerData.path);
      store.close();
      parentPort.postMessage('opened');
    })().catch(error => { throw error; });
  `,
      {
        eval: true,
        workerData: {
          path,
          signal: signal.buffer,
          module: new URL("../sqlite.ts", import.meta.url).href,
        },
      },
    );
    let first: LocalSqlite | undefined;
    try {
      assert.deepEqual(await once(waiting, "message"), ["before-lock"]);
      first = new LocalSqlite(path);
      const group = JSON.stringify({
        meastime: 1700000010,
        algo: 123,
        measures: [{ type: 11, value: 72, unit: 0, position: 6 }],
      });
      await first
        .prepare(
          `INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,
      meastime,weight_value,weight_unit,measures_json,group_json,payload_hash,first_received_at,last_received_at)
      VALUES(2,1,17,'device','[17]',0,1700000010,NULL,NULL,?,?, 'new',1700000010,1700000010)`,
        )
        .bind(JSON.stringify(JSON.parse(group).measures), group)
        .run();
      const finished = once(waiting, "message");
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      assert.deepEqual(await finished, ["opened"]);
      assert.deepEqual(
        {
          ...(await first
            .prepare(
              "SELECT group_json,weight_value,weight_unit FROM readings WHERE id=2",
            )
            .first()),
        },
        {
          group_json: group,
          weight_value: null,
          weight_unit: null,
        },
      );
      assert.equal(
        (await first
          .prepare("SELECT COUNT(*) AS n FROM readings")
          .first<any>())!.n,
        2,
      );
      assert.deepEqual(
        {
          ...(await first
            .prepare("SELECT * FROM health_sync_receipts")
            .first()),
        },
        {
          user_id: 17,
          reading_id: 1,
          metric: "weight_kg",
          synced_at: 1700000001,
        },
      );
    } finally {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      await waiting.terminate();
      first?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("upgrading resends the WBS04 roster once so it carries birth dates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yow-birth-date-roster-"));
  const path = join(dir, "household.db");
  try {
    const store = new LocalSqlite(path);
    const seed = JSON.stringify([{ id: 17, sn: "ALX" }]);
    for (const [id, model, sent, snapshot] of [
      [1, "WBS04", 1795000000, seed], // got a roster without bd: resend
      [2, "WBS04", null, seed], // never got a roster from YOW: leave alone
      [3, "WBS06", 1795000000, seed], // other model: leave alone
      [4, "WBS04", 1795000000, "[]"], // nobody left to send: leave alone
      [5, "WBS04", 1795000000, null], // no baseline: leave alone
    ] as const)
      await store
        .asD1()
        .prepare(
          "INSERT INTO scales(id,label,model,mac,secret,settings_ready,roster_enabled,roster_last_sent_at,roster_snapshot) VALUES(?,?,?,?,'0123456789abcdef',1,0,?,?)",
        )
        .bind(id, `Scale ${id}`, model, `02000000000${id}`, sent, snapshot)
        .run();
    // The first open already ran the migration on an empty table.
    await store
      .asD1()
      .prepare("DELETE FROM settings WHERE key='migration_wbs04_birth_date'")
      .run();
    store.close();
    const reopened = new LocalSqlite(path);
    const { results } = await reopened
      .asD1()
      .prepare("SELECT id,roster_enabled FROM scales ORDER BY id")
      .all<{ id: number; roster_enabled: number }>();
    assert.deepEqual(
      results.map((r) => [r.id, r.roster_enabled]),
      [[1, 1], [2, 0], [3, 0], [4, 0], [5, 0]],
    );
    // Once sent, later restarts don't queue it again.
    await reopened
      .asD1()
      .prepare("UPDATE scales SET roster_enabled=0 WHERE id=1")
      .run();
    reopened.close();
    const again = new LocalSqlite(path);
    const later = await again
      .asD1()
      .prepare("SELECT roster_enabled FROM scales WHERE id=1")
      .first<{ roster_enabled: number }>();
    again.close();
    assert.equal(later?.roster_enabled, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("health sync receipts gain a metric on upgrade and fresh databases start with it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yow-receipt-metric-"));
  const path = join(dir, "household.db");
  const shape = (database: DatabaseSync) =>
    (
      database.prepare("PRAGMA table_info(health_sync_receipts)").all() as any[]
    )
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
  try {
    const fresh = new LocalSqlite(join(dir, "fresh.db"));
    fresh.close();
    const freshRaw = new DatabaseSync(join(dir, "fresh.db"));
    assert.deepEqual(shape(freshRaw), ["user_id", "reading_id", "metric"]);
    freshRaw.close();

    // A database from before 0008 and 0017: weight-only receipts, no group_json.
    const old = new DatabaseSync(path);
    for (const file of [
      "0002_scale_core.sql",
      "0003_admin_sessions.sql",
      "0004_health_sync.sql",
      "0005_integrated_setup.sql",
      "0006_firmware_observations.sql",
      "0007_diagnostic_retention.sql",
    ])
      old.exec(
        readFileSync(
          new URL(`../../migrations/${file}`, import.meta.url),
          "utf8",
        ),
      );
    old.exec(`
    INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at)
      VALUES(17,'Alex','ALX',180,40,0,80,1700000000);
    INSERT INTO scales(id,label,model,mac,secret)
      VALUES(1,'Test','WBS13','020000000013','0123456789abcdef');
    INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,
      meastime,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at)
      VALUES(1,1,17,'device','[17]',0,1700000000,80000,-3,'[]','old',1700000000,1700000000);
    INSERT INTO health_sync_receipts VALUES(17,1,1700000001);
  `);
    assert.deepEqual(shape(old), ["user_id", "reading_id"]);
    old.close();
    for (let open = 0; open < 2; open++) {
      const store = new LocalSqlite(path);
      store.close();
      const upgraded = new DatabaseSync(path);
      assert.deepEqual(shape(upgraded), ["user_id", "reading_id", "metric"]);
      assert.deepEqual(
        upgraded.prepare("SELECT * FROM health_sync_receipts").all().map((r) => ({ ...r })),
        [
          {
            user_id: 17,
            reading_id: 1,
            metric: "weight_kg",
            synced_at: 1700000001,
          },
        ],
      );
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a receipt from a server that predates metrics is stored as weight", () => {
  const dir = mkdtempSync(join(tmpdir(), "yow-receipt-default-"));
  const path = join(dir, "household.db");
  try {
    new LocalSqlite(path).close();
    const database = new DatabaseSync(path);
    database.exec(`
    INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at)
      VALUES(17,'Alex','ALX',180,40,0,80,1700000000);
    INSERT INTO scales(id,label,model,mac,secret)
      VALUES(1,'Test','WBS13','020000000013','0123456789abcdef');
    INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,
      meastime,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at)
      VALUES(1,1,17,'device','[17]',0,1700000000,80000,-3,'[]','old',1700000000,1700000000);
  `);
    // The acknowledgment statement of the server before migration 0017.
    database
      .prepare(
        "INSERT OR IGNORE INTO health_sync_receipts(user_id,reading_id,synced_at) VALUES(?,?,?)",
      )
      .run(17, 1, 1700000001);
    const receipts = database
      .prepare("SELECT * FROM health_sync_receipts")
      .all()
      .map((r) => ({ ...r }));
    database.close();
    assert.deepEqual(receipts, [
      {
        user_id: 17,
        reading_id: 1,
        metric: "weight_kg",
        synced_at: 1700000001,
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Withings history already in Apple Health gets its other receipts on upgrade", () => {
  const dir = mkdtempSync(join(tmpdir(), "yow-receipt-import-"));
  const path = join(dir, "household.db");
  try {
    const old = new DatabaseSync(path);
    for (const file of [
      "0002_scale_core.sql",
      "0003_admin_sessions.sql",
      "0004_health_sync.sql",
      "0005_integrated_setup.sql",
      "0006_firmware_observations.sql",
      "0007_diagnostic_retention.sql",
    ])
      old.exec(
        readFileSync(
          new URL(`../../migrations/${file}`, import.meta.url),
          "utf8",
        ),
      );
    old.exec(`
    INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at)
      VALUES(17,'Alex','ALX',180,40,0,80,1700000000);
    INSERT INTO scales(id,label,model,mac,secret)
      VALUES(1,'Test','WBS13','020000000013','0123456789abcdef');
  `);
    const weight = '{"type":1,"value":80000,"unit":-3}';
    const fatFree = '{"type":5,"value":64000,"unit":-3}';
    const fatRatio = '{"type":6,"value":20,"unit":0}';
    const fatMass = '{"type":8,"value":16000,"unit":-3}';
    const imported = 1700000500;
    // [id, attribution, measures, receipt time]
    for (const [id, attribution, measures, syncedAt] of [
      [1, "import", [weight, fatMass], imported],
      [2, "import", [weight], imported],
      [3, "import", [weight, fatRatio], imported],
      [4, "import", [weight, fatFree], imported],
      // Imported to be sent, then sent by the Shortcut.
      [5, "import", [weight, fatMass], imported + 60],
      // Imported to be sent, not sent yet.
      [6, "import", [weight, fatMass], null],
      // Weighed on the scale and sent within the same second.
      [7, "device", [weight, fatMass], imported],
    ] as const) {
      old
        .prepare(
          "INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at) VALUES(?,1,17,?,'[]',0,?,80000,-3,?,?,?,?)",
        )
        .run(
          id,
          attribution,
          1600000000 + id,
          `[${measures.join(",")}]`,
          `hash-${id}`,
          imported,
          imported,
        );
      if (syncedAt !== null)
        old
          .prepare("INSERT INTO health_sync_receipts VALUES(17,?,?)")
          .run(id, syncedAt);
    }
    old.close();
    new LocalSqlite(path).close();
    const upgraded = new DatabaseSync(path);
    const receipts = upgraded
      .prepare(
        "SELECT reading_id,metric,synced_at FROM health_sync_receipts WHERE user_id=17 ORDER BY reading_id,metric",
      )
      .all()
      .map((r) => [r.reading_id, r.metric, r.synced_at]);
    upgraded.close();
    assert.deepEqual(receipts, [
      [1, "bmi", 1700000500],
      [1, "fat_free_mass_kg", 1700000500],
      [1, "fat_ratio_pct", 1700000500],
      [1, "weight_kg", 1700000500],
      [2, "bmi", 1700000500],
      [2, "weight_kg", 1700000500],
      [3, "bmi", 1700000500],
      [3, "fat_ratio_pct", 1700000500],
      [3, "weight_kg", 1700000500],
      [4, "bmi", 1700000500],
      [4, "fat_free_mass_kg", 1700000500],
      [4, "weight_kg", 1700000500],
      [5, "weight_kg", 1700000560],
      [7, "weight_kg", 1700000500],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
