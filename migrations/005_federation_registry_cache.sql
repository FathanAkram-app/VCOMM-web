-- Phase 2: last list of sites read from the master IP registry (Admin -> Federasi shows it when the
-- registry cannot be reached; see server/federation/registry.ts)
-- Idempotent: safe to run on every container start (see migrations/README.md)

CREATE TABLE IF NOT EXISTS federation_registry_cache (
  id INTEGER PRIMARY KEY DEFAULT 1,
  cache JSONB,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
