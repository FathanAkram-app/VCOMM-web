-- Phase 2: callsigns are not unique (shared/schema.ts: "multiple users can share"); login and
-- registration only check the NRP. Older site databases still carry a unique constraint on
-- users.callsign, which makes copying personnel from another site fail as soon as both sites have
-- the same callsign (e.g. sites set up from the same copy).
-- Idempotent: safe to run on every container start (see migrations/README.md)

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_callsign_unique;
DROP INDEX IF EXISTS users_callsign_unique;
