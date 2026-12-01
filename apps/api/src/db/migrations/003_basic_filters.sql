-- Filters of both kinds (services/filters.ts): what a source or a source collection keeps, and what each filter decided about a post.
CREATE TABLE filters (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK (kind IN ('smart', 'basic')),
  source_id TEXT REFERENCES sources(id),
  collection_id TEXT REFERENCES collections(id),
  keep_text TEXT,                  -- smart: the person's words
  drop_text TEXT,
  when_unsure TEXT NOT NULL DEFAULT 'keep' CHECK (when_unsure IN ('keep', 'drop')),
  conditions TEXT,                 -- basic: JSON { keep: [], drop: [] }
  enabled INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (source_id, kind),
  UNIQUE (collection_id, kind),
  CHECK ((source_id IS NULL) <> (collection_id IS NULL)),
  CHECK ((kind = 'smart') = (keep_text IS NOT NULL)),
  CHECK ((kind = 'basic') = (conditions IS NOT NULL))
) STRICT;

CREATE TABLE filter_verdicts (
  filter_id TEXT NOT NULL REFERENCES filters(id),
  item_id TEXT NOT NULL REFERENCES items(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  version INTEGER NOT NULL,
  keep_probability REAL,           -- smart: Jev's answer
  dropped INTEGER NOT NULL,
  applied_revision INTEGER,
  judged_at TEXT NOT NULL,
  PRIMARY KEY (filter_id, item_id)
) STRICT;

INSERT INTO filters (id, account_id, kind, source_id, collection_id, keep_text, drop_text, when_unsure, enabled, version, created_at, updated_at)
  SELECT id, account_id, 'smart', source_id, collection_id, keep_text, drop_text, when_unsure, enabled, version, created_at, updated_at FROM ai_filters;
INSERT INTO filter_verdicts (filter_id, item_id, account_id, version, keep_probability, dropped, applied_revision, judged_at)
  SELECT filter_id, item_id, account_id, version, keep_probability, dropped, applied_revision, judged_at FROM ai_filter_verdicts;
DROP TABLE ai_filter_verdicts;
DROP TABLE ai_filters;

CREATE INDEX filters_account ON filters(account_id);
CREATE INDEX filter_verdicts_item ON filter_verdicts(item_id);
CREATE INDEX filter_verdicts_account ON filter_verdicts(account_id);

ALTER TABLE items ADD COLUMN categories TEXT; -- JSON array of the categories the feed gave the post, as it wrote them; NULL: none known

UPDATE preferences SET value = json_remove(value, '$.mutedWords') WHERE json_type(value, '$.mutedWords') IS NOT NULL;
