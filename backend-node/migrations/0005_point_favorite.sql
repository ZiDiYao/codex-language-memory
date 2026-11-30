-- Learner organization is independent of encounters, review evidence and mastery.
-- Alembic 0002_point_favorite adds the same shared column; either runtime may run first.
ALTER TABLE lm_points ADD COLUMN IF NOT EXISTS favorite BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE alembic_version SET version_num='0002_point_favorite' WHERE version_num='0001_remote_storage';
UPDATE lm_node_migrations SET revision='0005_point_favorite' WHERE revision='0004_activity_events';
