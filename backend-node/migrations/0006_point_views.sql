-- Private expansion history starts here; do not infer views from learning history.
-- Alembic 0003_point_views creates the same shared table and may run first.
CREATE TABLE IF NOT EXISTS lm_point_views (
  tenant_id VARCHAR(64) NOT NULL,
  point_id INTEGER NOT NULL,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, point_id),
  FOREIGN KEY (tenant_id, point_id) REFERENCES lm_points(tenant_id, id) ON DELETE CASCADE
);
UPDATE alembic_version SET version_num='0003_point_views' WHERE version_num='0002_point_favorite';
UPDATE lm_node_migrations SET revision='0006_point_views' WHERE revision='0005_point_favorite';
