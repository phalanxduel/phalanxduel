-- Phase 2 autonomous identity: passwordless Ed25519 keys & single-use challenge nonces.
ALTER TABLE users
  ALTER COLUMN password_hash DROP NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS user_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key text NOT NULL UNIQUE,
  key_fingerprint text NOT NULL,
  label text DEFAULT 'Browser' NOT NULL,
  created_at timestamp DEFAULT now() NOT NULL,
  revoked_at timestamp
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS user_keys_user_id_idx ON user_keys (user_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS auth_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  public_key text NOT NULL,
  nonce text NOT NULL,
  purpose text NOT NULL,
  expires_at timestamp NOT NULL,
  used_at timestamp,
  created_at timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS auth_challenges_public_key_idx ON auth_challenges (public_key);
