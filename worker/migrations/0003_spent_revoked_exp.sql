-- 涅槃 Nirvana sync API — deleting an account no longer renews its daily budgets,
-- and signed-out sessions stay listed until every token of them has expired.

-- What a deleted account spent today (plus what the deletion wrote), until the day is over.
-- `id` is an HMAC of the account id (keyed with the session secret): no readable account id is kept.
CREATE TABLE IF NOT EXISTS spent (
  id         TEXT    PRIMARY KEY,
  day        TEXT    NOT NULL, -- UTC day
  quota_used INTEGER NOT NULL, -- rows written
  read_used  INTEGER NOT NULL  -- rows read
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS spent_day ON spent (day);

-- Rows written so far hold the expiry of the token used to sign out, at least 30 days after
-- signing in; a renewed token of the same session can live until 90 days after signing in.
UPDATE revoked SET exp = exp + 60 * 86400;
