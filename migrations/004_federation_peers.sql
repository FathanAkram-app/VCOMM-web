-- Phase 2: peer sites connected by an admin through pairing (Admin -> Federasi)
-- Idempotent: safe to run on every container start (see migrations/README.md)

CREATE TABLE IF NOT EXISTS federation_peers (
  site_code VARCHAR(32) PRIMARY KEY,
  site_name VARCHAR(100) NOT NULL,
  base_url VARCHAR(255) NOT NULL,
  secret VARCHAR(128) NOT NULL,
  paired_by INTEGER,
  paired_at TIMESTAMP NOT NULL DEFAULT NOW()
);
