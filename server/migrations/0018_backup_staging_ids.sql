-- A backup restore looks up the staged reading and scale of every row by the ID inside
-- its JSON. Without this index each lookup scans the whole section, so the restore time
-- grows with the square of the number of readings.
CREATE INDEX IF NOT EXISTS backup_staging_ids
  ON backup_staging_rows(import_id, section, json_extract(row_json, '$.id'));
