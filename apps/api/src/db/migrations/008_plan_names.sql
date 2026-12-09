-- The paid plans are More and Even More: accounts.plan holds 'more' and 'even_more' where it held 'plus' and 'pro'.
-- SQLite can't change a column's CHECK in place, so the values move to a new column that takes the old one's name.
ALTER TABLE accounts ADD COLUMN plan_name TEXT CHECK (plan_name IN ('free', 'more', 'even_more', 'unlimited'));
UPDATE accounts SET plan_name = CASE plan WHEN 'plus' THEN 'more' WHEN 'pro' THEN 'even_more' ELSE plan END;
ALTER TABLE accounts DROP COLUMN plan;
ALTER TABLE accounts RENAME COLUMN plan_name TO plan;

-- Plan changes in the audit log ("plan free -> plus; ..." from Administration, "plus -> pro" from the CLI) name the new plans.
UPDATE audit_events SET detail = substr(d, 2, length(d) - 2) FROM (
  SELECT id AS aid, replace(replace(replace(replace(' ' || detail || ';',
    ' plus -> ', ' more -> '), ' pro -> ', ' even_more -> '), '-> plus;', '-> more;'), '-> pro;', '-> even_more;') AS d
  FROM audit_events WHERE action IN ('admin_account_update', 'cli_set_plan') AND detail IS NOT NULL
) WHERE id = aid AND d <> ' ' || detail || ';';
