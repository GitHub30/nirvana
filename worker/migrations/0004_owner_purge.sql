-- 涅槃 Nirvana sync API — deleting cloud data takes effect at once and writes a bounded amount;
-- what is left is removed by the hourly job (worker/src/index.ts, `scheduled`).

-- The entries of an account are stored under `owner`, a random id of this incarnation of the account
-- (kv.sub holds it): the entries of a deleted account can then be removed a part at a time while the
-- account is created again with an empty store, and no entry carries the Google account id.
ALTER TABLE users ADD COLUMN owner TEXT NOT NULL DEFAULT '';
UPDATE users SET owner = lower(hex(randomblob(16)));
DELETE FROM kv WHERE sub NOT IN (SELECT sub FROM users);
UPDATE kv SET sub = (SELECT owner FROM users WHERE users.sub = kv.sub);

-- entries of deleted accounts still to be removed (`owner` as in users.owner)
CREATE TABLE IF NOT EXISTS purge (
  owner TEXT    PRIMARY KEY,
  since INTEGER NOT NULL -- when the account was deleted (ms)
) STRICT, WITHOUT ROWID;
