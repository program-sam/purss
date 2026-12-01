-- Small copies of podcast episodes' own covers (services/covers.ts). They can be made again, so they are not exported and not counted.
CREATE TABLE item_covers (
  item_id TEXT PRIMARY KEY REFERENCES items(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  url TEXT NOT NULL,               -- the item's picture (items.image_url) this answer is about
  state TEXT NOT NULL CHECK (state IN ('stored', 'show', 'none')),   -- show: it is the show's art again; none: no picture a cover could be, or it can't be fetched
  small BLOB,                      -- WebP
  large BLOB,                      -- WebP
  digest TEXT,                     -- sha256 hex of both; versions their addresses
  checked_at TEXT NOT NULL,
  CHECK ((state = 'stored') = (small IS NOT NULL AND large IS NOT NULL AND digest IS NOT NULL))
) STRICT;
CREATE INDEX item_covers_account ON item_covers(account_id);
CREATE INDEX item_covers_checked ON item_covers(checked_at);
