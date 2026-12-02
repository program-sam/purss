-- Beside a source's icon (a WebP), a small PNG of the same picture for emails, which cannot show WebP reliably.
-- NULL until the icon's next weekly check brings one, or when the worker could not make one.
ALTER TABLE source_icons ADD COLUMN png BLOB;
