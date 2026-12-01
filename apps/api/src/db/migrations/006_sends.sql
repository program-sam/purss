-- Send: one person sends one thing (an item, a source or a published page) to one email address.
-- What the limits count is send_attempts, kept 90 days. A send holds the frozen public snapshot, the sender's name and confirmed
-- address and a hash of the link's token; the recipient's address is sealed in it until the send has been handed on, and a
-- member's copy is a received card of their own. Nothing here records, where the sender can read it, whether an address belongs
-- to an account.

CREATE TABLE send_attempts (
  id TEXT PRIMARY KEY,
  sender_account_id TEXT NOT NULL REFERENCES accounts(id),
  request_id TEXT NOT NULL,                 -- the app's id for one press of Send: the same id with the same request is the same send
  fingerprint TEXT NOT NULL,                -- SHA-256 of the request, to tell a replay from a different request under the same id
  recipient_key TEXT NOT NULL,              -- HMAC of the lower-case address under secrets/send-key
  is_new_address INTEGER NOT NULL CHECK (is_new_address IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (sender_account_id, request_id)
) STRICT;
CREATE INDEX send_attempts_sender ON send_attempts(sender_account_id, created_at);
CREATE INDEX send_attempts_recipient ON send_attempts(sender_account_id, recipient_key);
CREATE INDEX send_attempts_created ON send_attempts(created_at);

CREATE TABLE sends (
  id TEXT PRIMARY KEY REFERENCES send_attempts(id),
  sender_account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK (kind IN ('item', 'source', 'publication')),
  target_id TEXT NOT NULL,                  -- the item, source or publication of the sender's, checked again before anything is handed on
  snapshot TEXT NOT NULL,                   -- JSON: the public text and addresses, taken from an allowlist when it was sent
  sender_name TEXT NOT NULL,
  sender_address TEXT NOT NULL,
  note TEXT,
  token_hash TEXT NOT NULL UNIQUE,          -- SHA-256 of the token in the link's fragment
  recipient_key TEXT NOT NULL,
  sealed_message TEXT,                      -- the email as it will go, sealed with the mail queue's key (it holds the address and the link's token); null once decided
  state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'dropped')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT                           -- the one moment the recipient was decided: a card, mail, both or neither
) STRICT;
CREATE INDEX sends_pending ON sends(created_at) WHERE state = 'pending';
CREATE INDEX sends_sender ON sends(sender_account_id);
CREATE INDEX sends_expiry ON sends(expires_at);

-- What the installation's and an address's daily ceilings count: one row for each send handed on, with the address's HMAC and the time. It
-- names no sender and no send, so deleting an account or a send gives nothing back; rows older than 24 hours go.
CREATE TABLE send_reservations (
  recipient_key TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX send_reservations_address ON send_reservations(recipient_key, at);
CREATE INDEX send_reservations_at ON send_reservations(at);

-- One row for each send accepted, with the time and nothing else (no sender, address or send), written when it is accepted and never changed by what
-- becomes of it afterwards: the installation's busy answer counts these, so it can't depend on any recipient. Rows older than 24 hours go.
CREATE TABLE send_accepts (
  at TEXT NOT NULL
) STRICT;
CREATE INDEX send_accepts_at ON send_accepts(at);

-- One message waiting to go for each send, in its own lane apart from account mail.
CREATE TABLE send_queue (
  id TEXT PRIMARY KEY,
  send_id TEXT NOT NULL UNIQUE,
  sealed TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'claimed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  next_attempt_at TEXT NOT NULL,
  claimed_at TEXT
) STRICT;
CREATE INDEX send_queue_due ON send_queue(next_attempt_at) WHERE state = 'queued';

-- A member's copy. The row stays, emptied, after the card is removed, until the send would have expired: a replay can't make it again.
CREATE TABLE received_cards (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  send_id TEXT,                             -- null for a card that came from an export
  kind TEXT CHECK (kind IN ('item', 'source', 'publication')),
  snapshot TEXT,
  sender_name TEXT,
  sender_address TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  handled_at TEXT,
  removed_at TEXT,
  expires_at TEXT NOT NULL,
  UNIQUE (account_id, send_id)
) STRICT;
CREATE INDEX received_cards_account ON received_cards(account_id, created_at);
CREATE INDEX received_cards_expiry ON received_cards(expires_at);

-- The addresses a person has sent to, to suggest again.
CREATE TABLE send_people (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  address TEXT NOT NULL,
  last_sent_at TEXT NOT NULL,
  UNIQUE (account_id, address)
) STRICT;

-- A block made in the app is the recipient's account's; one made from an email is the recipient's address's.
CREATE TABLE send_blocks (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES accounts(id),
  recipient_key TEXT,
  sender_account_id TEXT NOT NULL REFERENCES accounts(id),
  sender_name TEXT NOT NULL,
  sender_address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((account_id IS NULL) <> (recipient_key IS NULL))
) STRICT;
CREATE UNIQUE INDEX send_blocks_account ON send_blocks(account_id, sender_account_id) WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX send_blocks_key ON send_blocks(recipient_key, sender_account_id) WHERE recipient_key IS NOT NULL;

-- An address that asked for no more email like this, from anyone.
CREATE TABLE mail_optouts (
  recipient_key TEXT PRIMARY KEY,
  send_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE send_reports (
  id TEXT PRIMARY KEY,
  send_id TEXT,
  sender_account_id TEXT REFERENCES accounts(id),
  origin TEXT NOT NULL CHECK (origin IN ('email', 'card')),   -- where it was made: the email's link, or a member's card
  reporter_account_id TEXT REFERENCES accounts(id),   -- the member who reported a card; null for an email, and once that member has gone
  kind TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_address TEXT NOT NULL,
  note TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('copyright', 'illegal', 'spam', 'harassment', 'privacy', 'other')),
  details TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT CHECK (resolution IN ('dismissed', 'paused')),
  resolved_by TEXT
) STRICT;
CREATE INDEX send_reports_open ON send_reports(created_at) WHERE resolved_at IS NULL;
CREATE INDEX send_reports_sender ON send_reports(sender_account_id);

CREATE TABLE send_pauses (
  sender_account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  reason TEXT NOT NULL,
  paused_by TEXT,
  paused_at TEXT NOT NULL
) STRICT;

-- Requests the sender was refused (a limit), kept 90 days for the per-sender counts.
CREATE TABLE send_refusals (
  id TEXT PRIMARY KEY,
  sender_account_id TEXT NOT NULL REFERENCES accounts(id),
  at TEXT NOT NULL,
  reason TEXT NOT NULL
) STRICT;
CREATE INDEX send_refusals_sender ON send_refusals(sender_account_id, at);
CREATE INDEX send_refusals_at ON send_refusals(at);
