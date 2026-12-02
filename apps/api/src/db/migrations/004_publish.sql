-- A basket or collection made a public page is a publication: the tables, their columns and their indexes
-- take that name. Rows keep their ids, slugs and notes.

ALTER TABLE shares RENAME TO publications;
ALTER TABLE share_notes RENAME TO publication_notes;
ALTER TABLE share_reports RENAME TO publication_reports;
ALTER TABLE publication_notes RENAME COLUMN share_id TO publication_id;
ALTER TABLE publication_reports RENAME COLUMN share_id TO publication_id;

DROP INDEX shares_account;
DROP INDEX share_notes_item;
DROP INDEX share_reports_share;
CREATE INDEX publications_account ON publications(account_id);
CREATE INDEX publication_notes_item ON publication_notes(item_id);
CREATE INDEX publication_reports_publication ON publication_reports(publication_id, resolved_at);

-- Words stored in rows that are still in use: a review waiting for its confirmation, and the notices that
-- later reports, takedowns and restorations of the same page update instead of repeating.
UPDATE confirm_tokens SET purpose = 'publication-publish' WHERE purpose = 'share-publish';
UPDATE notifications SET dedup_key = 'publication-report:' || substr(dedup_key, 14) WHERE dedup_key LIKE 'share-report:%';
UPDATE notifications SET dedup_key = 'publication-takedown:' || substr(dedup_key, 16) WHERE dedup_key LIKE 'share-takedown:%';
UPDATE notifications SET dedup_key = 'publication-restore:' || substr(dedup_key, 15) WHERE dedup_key LIKE 'share-restore:%';
