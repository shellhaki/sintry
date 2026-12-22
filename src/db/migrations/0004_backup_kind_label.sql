-- Backup kind/label: manual, scheduled and pre-restore safety snapshots are
-- distinguishable restore points in the timeline.
ALTER TABLE backups ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'scheduled';
ALTER TABLE backups ADD COLUMN IF NOT EXISTS label text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'backups_kind_check'
  ) THEN
    ALTER TABLE backups ADD CONSTRAINT backups_kind_check
      CHECK (kind IN ('scheduled', 'manual', 'pre_restore'));
  END IF;
END $$;
