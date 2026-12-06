-- 涅槃 Nirvana sync API — the column that holds an entry's owner is named `owner`, and no account is
-- ever without one.
--
-- Renaming the column makes every Worker from before this migration fail on the entries (sync,
-- deletion and the hourly job answer with an error and write nothing), and this Worker fails the same
-- way on the schema from before it: whichever of `migrations apply` and `deploy` runs first, nothing
-- is written in the wrong place in between. (Index kv_sub_rev keeps its name; it now covers owner.)
ALTER TABLE kv RENAME COLUMN sub TO owner;

-- An account row always gets its own owner (a Worker from before 0004 would leave it empty, and
-- every such account would share one store).
CREATE TRIGGER IF NOT EXISTS users_owner_required BEFORE INSERT ON users WHEN NEW.owner = ''
BEGIN
  SELECT RAISE(ABORT, 'users.owner is required');
END;

-- Repairs what a Worker from before 0004 could have done while 0004 was being deployed. On a database
-- that was not touched in that window these statements change nothing.
-- 1. Accounts it created have no owner: give each its own, and a new epoch, so that their devices
--    pull from the start and send all their records again (`reset` in the sync API).
UPDATE users SET owner = lower(hex(randomblob(16))), created_at = created_at + 1 WHERE owner = '';
-- 2. What it wrote went under the Google account id, where nothing reads it: a new epoch makes the
--    devices of those accounts send those records again under the account's owner.
UPDATE users SET created_at = created_at + 1 WHERE EXISTS (SELECT 1 FROM kv WHERE kv.owner = users.sub);
-- 3. What each account stores, counted again from its entries.
UPDATE users SET
  key_count = (SELECT count(*) FROM kv WHERE kv.owner = users.owner),
  bytes_used = (SELECT coalesce(sum(length(CAST(k AS BLOB)) + length(CAST(v AS BLOB))), 0) FROM kv WHERE kv.owner = users.owner);
-- 4. Entries that belong to no account (written under a Google account id or an empty owner, or left
--    by a deletion that wrote no purge row) are removed by the hourly job.
INSERT INTO purge (owner, since)
SELECT DISTINCT owner, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM kv WHERE owner NOT IN (SELECT owner FROM users)
ON CONFLICT (owner) DO NOTHING;
