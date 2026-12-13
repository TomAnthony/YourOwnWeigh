-- WBS04 rosters now carry each person's birth date (bd), which the scale
-- needs for vascular age. Queue the roster once more for scales that already
-- received one from YOW without it; scales that never did keep their people.
-- Like queueRosterEdits, only scales with a usable roster baseline: a roster
-- that cannot be built while queued would fail the scale's sessions.
-- The marker row makes the local server, which runs this on every start,
-- apply it only once.
UPDATE scales SET roster_enabled=1
WHERE model='WBS04' AND settings_ready=1 AND roster_last_sent_at IS NOT NULL
  AND json_valid(roster_snapshot)
  AND json_array_length(roster_snapshot) BETWEEN 1 AND 8
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key='migration_wbs04_birth_date');
INSERT OR IGNORE INTO settings(key,value) VALUES('migration_wbs04_birth_date','1');
