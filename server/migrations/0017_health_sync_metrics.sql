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
DROP TABLE health_sync_receipts;
ALTER TABLE health_sync_receipts_metrics RENAME TO health_sync_receipts;
