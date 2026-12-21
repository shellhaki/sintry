-- Completeness audit fixes:
-- - alerts gain 'acknowledged' status + ack columns; one unresolved alert
--   per (database, rule) now spans open+acknowledged.
-- - org_invites gain 'expired' status so expiry cleanup frees the
--   one-pending-per-email slot instead of blocking re-invites.
-- - Partial unique indexes back job dedupe for queued jobs (same kind +
--   databaseId, or kind + backupId for verify/restore). Duplicate queued
--   rows are removed first (earliest kept); running jobs are untouched.
--
-- Rollback: drop the two job indexes; alert/invite status values written
-- after this migration ('acknowledged'/'expired') would need remapping
-- before restoring the old CHECK constraints.

ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_status_check;
ALTER TABLE alerts ADD CONSTRAINT alerts_status_check
  CHECK (status IN ('open', 'acknowledged', 'resolved'));
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS acknowledged_by uuid
  REFERENCES users (id) ON DELETE SET NULL;

DROP INDEX IF EXISTS alerts_one_open_per_database_rule;
CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_unresolved_per_database_rule
  ON alerts (database_id, rule)
  WHERE status IN ('open', 'acknowledged') AND database_id IS NOT NULL;

ALTER TABLE org_invites DROP CONSTRAINT IF EXISTS org_invites_status_check;
ALTER TABLE org_invites ADD CONSTRAINT org_invites_status_check
  CHECK (status IN ('pending', 'accepted', 'revoked', 'expired'));

-- Remove duplicate queued jobs before adding unique indexes (keep earliest).
DELETE FROM jobs j
 USING jobs keep
 WHERE j.status = 'queued' AND keep.status = 'queued'
   AND j.kind = keep.kind
   AND j.payload ->> 'databaseId' IS NOT NULL
   AND j.payload ->> 'databaseId' = keep.payload ->> 'databaseId'
   AND j.kind IN ('backup', 'prune')
   AND (keep.created_at, keep.id) < (j.created_at, j.id);

DELETE FROM jobs j
 USING jobs keep
 WHERE j.status = 'queued' AND keep.status = 'queued'
   AND j.kind = keep.kind
   AND j.payload ->> 'backupId' IS NOT NULL
   AND j.payload ->> 'backupId' = keep.payload ->> 'backupId'
   AND j.kind IN ('verify', 'restore')
   AND (keep.created_at, keep.id) < (j.created_at, j.id);

CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_queued_per_database_kind
  ON jobs (kind, (payload ->> 'databaseId'))
  WHERE status = 'queued' AND kind IN ('backup', 'prune')
    AND payload ->> 'databaseId' IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_queued_per_backup_kind
  ON jobs (kind, (payload ->> 'backupId'))
  WHERE status = 'queued' AND kind IN ('verify', 'restore')
    AND payload ->> 'backupId' IS NOT NULL;

-- Cursor pagination orderings.
CREATE INDEX IF NOT EXISTS backups_database_created_id_idx
  ON backups (database_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS verifications_backup_created_id_idx
  ON verifications (backup_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS alerts_org_opened_id_idx
  ON alerts (org_id, opened_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_events_org_created_id_idx
  ON audit_events (org_id, created_at DESC, id DESC);
