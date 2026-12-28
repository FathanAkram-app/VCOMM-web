-- Superadmin: soft delete and last-seen presence.
-- Additive and safe to run more than once. The server also applies this at startup
-- (server/ensure-schema.ts), so offline installs need no manual step.

ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamp;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at timestamp;
ALTER TABLE military_ranks ADD COLUMN IF NOT EXISTS deleted_at timestamp;
ALTER TABLE military_branches ADD COLUMN IF NOT EXISTS deleted_at timestamp;
