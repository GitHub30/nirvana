-- 涅槃 Nirvana sync API — read budget, storage caps and revocable sessions.
-- quota_used now counts rows as D1 bills them: every stored entry is two rows written
-- (the kv row and its kv_sub_rev index entry) and every write batch also updates the users row.

-- daily read budget (UTC day, rows read)
ALTER TABLE users ADD COLUMN read_day TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN read_used INTEGER NOT NULL DEFAULT 0;
-- what the account stores (bounded per account)
ALTER TABLE users ADD COLUMN key_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN bytes_used INTEGER NOT NULL DEFAULT 0;
-- id of the latest write batch: the batch's INSERT only runs when its guarded UPDATE did
ALTER TABLE users ADD COLUMN push_id TEXT NOT NULL DEFAULT '';

UPDATE users SET
  key_count = (SELECT count(*) FROM kv WHERE kv.sub = users.sub),
  bytes_used = (SELECT coalesce(sum(length(CAST(k AS BLOB)) + length(CAST(v AS BLOB))), 0) FROM kv WHERE kv.sub = users.sub);

-- sessions ended by signing out, kept until they would have expired anyway
CREATE TABLE IF NOT EXISTS revoked (
  sid TEXT    PRIMARY KEY,
  exp INTEGER NOT NULL -- seconds
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS revoked_exp ON revoked (exp);
