-- Sintry control-plane schema, initial migration.
-- Metadata only: backup objects live in S3-compatible storage, never here.
-- Credentials are stored encrypted (text ciphertext produced by src/crypto);
-- plaintext secrets must never be written to any column in this schema.
--
-- Rollback: this is the initial schema, so there is no data-preserving down
-- migration. Rolling back means dropping these tables (destroying control
-- plane metadata) or restoring the control-plane database from backup.
-- Backup objects in customer buckets are untouched either way.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- orgs/users
CREATE TABLE IF NOT EXISTS orgs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  name text,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  email_verified_at timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, email)
);
-- One account per email address across the product (login is by email).
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (lower(email));
CREATE INDEX IF NOT EXISTS users_org_id_idx ON users (org_id);

CREATE TABLE IF NOT EXISTS login_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  user_id uuid REFERENCES users (id) ON DELETE CASCADE,
  org_id uuid REFERENCES orgs (id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_codes_email_created_idx
  ON login_codes (lower(email), created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  ip text,
  user_agent text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_org_id_idx ON sessions (org_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at);

-- ------------------------------------------------------------ storage targets
CREATE TABLE IF NOT EXISTS storage_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'default',
  kind text NOT NULL DEFAULT 'managed' CHECK (kind IN ('managed', 'byo')),
  endpoint text,
  bucket text,
  region text,
  prefix text NOT NULL DEFAULT '',
  -- Encrypted credential columns (ciphertext only).
  access_key_id_encrypted text,
  secret_access_key_encrypted text,
  credentials_encrypted text,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'managed' OR bucket IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS storage_targets_org_id_idx ON storage_targets (org_id);
CREATE UNIQUE INDEX IF NOT EXISTS storage_targets_one_default_per_org
  ON storage_targets (org_id) WHERE is_default;

-- ----------------------------------------------------------------- databases
CREATE TABLE IF NOT EXISTS databases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  storage_target_id uuid REFERENCES storage_targets (id) ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  provider text NOT NULL DEFAULT 'generic'
    CHECK (provider IN ('neon', 'supabase', 'generic')),
  -- Encrypted connection string (ciphertext only, never plaintext).
  connection_string_encrypted text NOT NULL,
  host text,
  postgres_version text,
  interval_minutes integer NOT NULL DEFAULT 1440 CHECK (interval_minutes >= 15),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'watching', 'paused', 'broken')),
  measured_size_bytes bigint CHECK (measured_size_bytes IS NULL OR measured_size_bytes >= 0),
  last_dump_duration_ms integer
    CHECK (last_dump_duration_ms IS NULL OR last_dump_duration_ms >= 0),
  last_backup_at timestamptz,
  last_verified_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS databases_org_id_idx ON databases (org_id);
CREATE INDEX IF NOT EXISTS databases_status_idx ON databases (status);
CREATE INDEX IF NOT EXISTS databases_storage_target_id_idx
  ON databases (storage_target_id);

-- ------------------------------------------------------------------ policies
CREATE TABLE IF NOT EXISTS policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  database_id uuid NOT NULL UNIQUE REFERENCES databases (id) ON DELETE CASCADE,
  interval_minutes integer CHECK (interval_minutes IS NULL OR interval_minutes >= 15),
  min_interval_minutes integer NOT NULL DEFAULT 15 CHECK (min_interval_minutes >= 15),
  -- Retention shape: keep all, then daily, weekly, monthly (see scheduler).
  keep_all_hours integer NOT NULL DEFAULT 24 CHECK (keep_all_hours >= 0),
  daily_days integer NOT NULL DEFAULT 7 CHECK (daily_days >= 0),
  weekly_weeks integer NOT NULL DEFAULT 4 CHECK (weekly_weeks >= 0),
  monthly_months integer NOT NULL DEFAULT 6 CHECK (monthly_months >= 0),
  retention jsonb NOT NULL DEFAULT
    '{"keepAllHours":24,"dailyDays":7,"weeklyWeeks":4,"monthlyMonths":6}'::jsonb,
  verification_mode text NOT NULL DEFAULT 'every'
    CHECK (verification_mode IN ('every', 'sampled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS policies_org_id_idx ON policies (org_id);

-- ------------------------------------------------------------------- backups
CREATE TABLE IF NOT EXISTS backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  -- RESTRICT: deleting a database must not silently drop backup metadata
  -- for objects that may live in a customer-owned bucket.
  database_id uuid NOT NULL REFERENCES databases (id) ON DELETE RESTRICT,
  storage_target_id uuid REFERENCES storage_targets (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'pruned')),
  started_at timestamptz,
  finished_at timestamptz,
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  sha256 text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  object_key text,
  postgres_version text,
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  manifest jsonb,
  wrapped_data_key text,
  error text,
  pruned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backups_org_id_idx ON backups (org_id);
CREATE INDEX IF NOT EXISTS backups_database_created_idx
  ON backups (database_id, created_at DESC);
CREATE INDEX IF NOT EXISTS backups_database_status_idx
  ON backups (database_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS backups_object_key_unique
  ON backups (object_key) WHERE object_key IS NOT NULL;

-- -------------------------------------------------------------- verifications
CREATE TABLE IF NOT EXISTS verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  backup_id uuid NOT NULL REFERENCES backups (id) ON DELETE CASCADE,
  database_id uuid NOT NULL REFERENCES databases (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'passed', 'failed', 'skipped')),
  started_at timestamptz,
  finished_at timestamptz,
  duration_ms integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  check_results jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS verifications_org_id_idx ON verifications (org_id);
CREATE INDEX IF NOT EXISTS verifications_backup_id_idx ON verifications (backup_id);
CREATE INDEX IF NOT EXISTS verifications_database_status_idx
  ON verifications (database_id, status, created_at DESC);

-- ---------------------------------------------------------------------- jobs
CREATE TABLE IF NOT EXISTS jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES orgs (id) ON DELETE CASCADE,
  database_id uuid REFERENCES databases (id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('backup', 'verify', 'prune', 'restore')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  locked_by text,
  locked_at timestamptz,
  last_error text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_claim_idx
  ON jobs (run_at, created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS jobs_org_id_idx ON jobs (org_id);
CREATE INDEX IF NOT EXISTS jobs_database_id_idx ON jobs (database_id);
CREATE INDEX IF NOT EXISTS jobs_payload_database_idx
  ON jobs ((payload ->> 'databaseId'));
-- One dump at a time per database: at most one *running* backup job whose
-- payload names a given database. (Queued duplicates are prevented by the
-- scheduler guard; the queue claim query also refuses to start a backup
-- while another backup for the same database is running.)
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_running_backup_per_database
  ON jobs ((payload ->> 'databaseId'))
  WHERE kind = 'backup' AND status = 'running'
    AND payload ->> 'databaseId' IS NOT NULL;

-- -------------------------------------------------------------------- alerts
CREATE TABLE IF NOT EXISTS alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  database_id uuid REFERENCES databases (id) ON DELETE CASCADE,
  rule text NOT NULL CHECK (rule IN (
    'backup_failed', 'backup_overdue', 'size_anomaly',
    'verification_failed', 'connection_broken'
  )),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  message text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  channels_notified jsonb NOT NULL DEFAULT '[]'::jsonb,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alerts_org_status_idx ON alerts (org_id, status);
CREATE INDEX IF NOT EXISTS alerts_database_id_idx ON alerts (database_id);
-- One open alert per (database, rule); re-opening after resolution is a new row.
CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open_per_database_rule
  ON alerts (database_id, rule) WHERE status = 'open' AND database_id IS NOT NULL;

-- -------------------------------------------------------------- audit events
CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  actor_type text NOT NULL DEFAULT 'user'
    CHECK (actor_type IN ('user', 'system', 'worker')),
  action text NOT NULL,
  target_type text,
  target_id uuid,
  ip text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_events_org_created_idx
  ON audit_events (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_target_idx
  ON audit_events (target_type, target_id);

-- ------------------------------------------------------------------ webhooks
CREATE TABLE IF NOT EXISTS webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  url text NOT NULL,
  -- Encrypted signing secret (ciphertext only).
  secret_encrypted text,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  last_delivered_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhooks_org_id_idx ON webhooks (org_id);

-- ------------------------------------------------------------- updated_at ---
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'orgs', 'users', 'login_codes', 'sessions', 'storage_targets',
    'databases', 'policies', 'backups', 'verifications', 'jobs',
    'alerts', 'audit_events', 'webhooks'
  ]
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_set_updated_at ON %I', t, t);
    EXECUTE format(
      'CREATE TRIGGER %I_set_updated_at BEFORE UPDATE ON %I
       FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t, t);
  END LOOP;
END;
$$;
