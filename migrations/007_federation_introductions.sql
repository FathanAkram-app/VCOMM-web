-- Phase 2: sites introduced through a site in between connect directly (see
-- server/federation/introduction.ts). introduced_by = the site that introduced the peer; the block
-- list keeps a site an admin removed from being introduced again.
-- Idempotent: safe to run on every container start (see migrations/README.md)

ALTER TABLE federation_peers ADD COLUMN IF NOT EXISTS introduced_by VARCHAR(32);

CREATE TABLE IF NOT EXISTS federation_introduce_block (
  site_code VARCHAR(32) PRIMARY KEY,
  blocked_at TIMESTAMP NOT NULL DEFAULT NOW()
);
