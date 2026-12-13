-- A published page's layout (a list, or cards with pictures) and the CSS its curator added.
ALTER TABLE publications ADD COLUMN layout TEXT NOT NULL DEFAULT 'list' CHECK (layout IN ('list', 'cards'));
ALTER TABLE publications ADD COLUMN custom_css TEXT;
