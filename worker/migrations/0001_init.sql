-- 涅槃 Nirvana sync API — initial schema.
-- Only the pseudonymous Google account id (`sub`) is stored: no name, e-mail or picture.

CREATE TABLE IF NOT EXISTS users (
  sub        TEXT    PRIMARY KEY,
  -- session generation: tokens carry it, so changing it revokes every session.
  -- Starts at the creation time (ms) so a re-created account never revives old tokens.
  gen        INTEGER NOT NULL,
  -- per-user change counter; every accepted push gets the next value
  rev        INTEGER NOT NULL DEFAULT 0,
  -- daily write budget (UTC day, rows)
  quota_day  TEXT    NOT NULL DEFAULT '',
  quota_used INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS kv (
  sub TEXT    NOT NULL,
  k   TEXT    NOT NULL,
  v   TEXT    NOT NULL, -- JSON text of the value
  u   INTEGER NOT NULL, -- client timestamp (ms), last-writer-wins
  rev INTEGER NOT NULL, -- users.rev when this version was written
  PRIMARY KEY (sub, k)
) STRICT, WITHOUT ROWID;

-- delta pulls: WHERE sub = ? AND (rev, k) > (?, ?) ORDER BY rev, k
CREATE INDEX IF NOT EXISTS kv_sub_rev ON kv (sub, rev, k);
