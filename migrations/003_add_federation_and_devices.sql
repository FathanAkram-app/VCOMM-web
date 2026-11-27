-- Phase 2: site-to-site federation + device hardware IDs
-- Idempotent: safe to run on every container start (see migrations/README.md)

-- Shadow users: rows that mirror an account living on another site
ALTER TABLE users ADD COLUMN IF NOT EXISTS home_site VARCHAR(32);
ALTER TABLE users ADD COLUMN IF NOT EXISTS remote_user_id INTEGER;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_home_site_remote_user_id_unique UNIQUE (home_site, remote_user_id);
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- Devices that have logged in
CREATE TABLE IF NOT EXISTS user_devices (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL CONSTRAINT user_devices_user_id_users_id_fk REFERENCES users(id),
  hardware_id VARCHAR(128) NOT NULL,
  device_name VARCHAR(255),
  app_version VARCHAR(32),
  platform VARCHAR(16),
  last_ip VARCHAR(45),
  first_login_at TIMESTAMP DEFAULT NOW(),
  last_login_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT user_devices_user_id_hardware_id_unique UNIQUE (user_id, hardware_id)
);
CREATE INDEX IF NOT EXISTS "IDX_user_devices_hardware_id" ON user_devices (hardware_id);

-- Stable cross-site ids (gen_random_uuid is built in from PostgreSQL 13)
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS global_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS home_site VARCHAR(32);
DO $$ BEGIN
  ALTER TABLE conversations ADD CONSTRAINT conversations_global_id_unique UNIQUE (global_id);
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS global_id UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE messages ADD COLUMN IF NOT EXISTS origin_site VARCHAR(32);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_status VARCHAR(16) NOT NULL DEFAULT 'sent';
DO $$ BEGIN
  ALTER TABLE messages ADD CONSTRAINT messages_global_id_unique UNIQUE (global_id);
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL;
END $$;

-- Store-and-forward queue of events for peer sites
CREATE TABLE IF NOT EXISTS federation_outbox (
  id SERIAL PRIMARY KEY,
  peer_site VARCHAR(32) NOT NULL,
  event_id UUID NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  payload JSONB NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT federation_outbox_event_id_unique UNIQUE (event_id)
);
CREATE INDEX IF NOT EXISTS "IDX_federation_outbox_peer_site" ON federation_outbox (peer_site, id);
