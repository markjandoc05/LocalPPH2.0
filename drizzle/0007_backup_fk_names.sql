-- 0003 declared these foreign keys inline, so Postgres named them "<table>_<column>_fkey".
-- Rename them to the names Drizzle expects (see src/db/schema.ts) so later generated
-- migrations can find them. Safe to run more than once.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'backup_snapshots_created_by_id_fkey') THEN
    ALTER TABLE "backup_snapshots" RENAME CONSTRAINT "backup_snapshots_created_by_id_fkey" TO "backup_snapshots_created_by_id_users_id_fk";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'backup_snapshots_restored_by_id_fkey') THEN
    ALTER TABLE "backup_snapshots" RENAME CONSTRAINT "backup_snapshots_restored_by_id_fkey" TO "backup_snapshots_restored_by_id_users_id_fk";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'backup_schedules_updated_by_id_fkey') THEN
    ALTER TABLE "backup_schedules" RENAME CONSTRAINT "backup_schedules_updated_by_id_fkey" TO "backup_schedules_updated_by_id_users_id_fk";
  END IF;
END $$;
