-- A notification that only waits in the bell: no phone is woken for it and no browser or desktop alert is shown.
-- Failed readable copies are made this way, and so are the "On this day" notices made before that became opt-in
-- (dedup key 'reminder:<date>'; the notices for days set with Remind me are 'remind:<id>:<date>' and keep their alerts).
-- Every other notification keeps its alerts.
ALTER TABLE notifications ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0 CHECK (quiet IN (0, 1));
UPDATE notifications SET quiet = 1 WHERE kind = 'system' AND json_extract(data, '$.filter') = 'capture-failed';
UPDATE notifications SET quiet = 1 WHERE kind = 'reminder' AND dedup_key LIKE 'reminder:%';
