-- Health sync acknowledges each metric of a reading separately (weight, BMI, body
-- fat, fat-free mass). Existing receipts were weight-only, so they become weight_kg.
-- The metric is validated in code, not by a CHECK, so new metrics need no rebuild.
-- The default keeps weight receipts from an older server on this schema (a rollback, or
-- Cloudflare between migration and deploy): its INSERT OR IGNORE names no metric.
CREATE TABLE health_sync_receipts_metrics (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reading_id INTEGER NOT NULL REFERENCES readings(id) ON DELETE CASCADE,
    metric TEXT NOT NULL DEFAULT 'weight_kg',
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, reading_id, metric)
);
INSERT INTO health_sync_receipts_metrics (user_id,reading_id,metric,synced_at)
SELECT user_id,reading_id,'weight_kg',synced_at FROM health_sync_receipts;

-- A Withings history imported as already in Apple Health got weight receipts only. Add
-- the ones a new import writes, so its BMI and body composition are not sent again. The
-- import gave the reading and its receipt the same time; a Shortcut receipt is later.
-- Types: 5 fat-free mass, 6 fat ratio, 8 fat mass (the other two are calculated from it).
INSERT INTO health_sync_receipts_metrics (user_id,reading_id,metric,synced_at)
SELECT h.user_id,h.reading_id,m.value,h.synced_at
FROM health_sync_receipts h JOIN readings r ON r.id=h.reading_id
JOIN json_each('["bmi","fat_ratio_pct","fat_free_mass_kg"]') m
WHERE r.attribution='import' AND h.synced_at=r.first_received_at
  AND (m.value='bmi' OR EXISTS (
    SELECT 1 FROM json_each(r.measures_json) x
    WHERE json_extract(x.value,'$.type') IN (8,CASE m.value WHEN 'fat_ratio_pct' THEN 6 ELSE 5 END)));

DROP TABLE health_sync_receipts;
ALTER TABLE health_sync_receipts_metrics RENAME TO health_sync_receipts;
