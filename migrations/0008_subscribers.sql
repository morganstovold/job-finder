-- People who signed up for alerts on the dashboard: by email (double opt-in) or Pushover.
CREATE TABLE IF NOT EXISTS subscribers (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  kind               TEXT NOT NULL,             -- 'email' | 'pushover'
  address            TEXT NOT NULL,             -- lowercased email, or Pushover user key
  categories         TEXT NOT NULL,             -- 'emt', 'ff' or 'emt,ff'
  token              TEXT NOT NULL UNIQUE,      -- secret for confirm / manage / unsubscribe links
  status             TEXT NOT NULL DEFAULT 'pending',  -- pending | active | unsubscribed
  created_at         INTEGER NOT NULL,
  confirmed_at       INTEGER,
  last_link_sent_at  INTEGER,                   -- confirm/manage email cooldown
  UNIQUE (kind, address)
);
CREATE INDEX IF NOT EXISTS subscribers_active ON subscribers (status);
