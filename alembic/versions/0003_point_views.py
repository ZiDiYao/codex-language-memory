"""Record first expanded views separately from learning records and evidence."""

from alembic import op
import sqlalchemy as sa


revision = "0003_point_views"
down_revision = "0002_point_favorite"
branch_labels = None
depends_on = None


def upgrade():
    if op.get_context().as_sql:
        op.execute("""CREATE TABLE IF NOT EXISTS lm_point_views (
            tenant_id VARCHAR(64) NOT NULL,
            point_id INTEGER NOT NULL,
            viewed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (tenant_id, point_id),
            FOREIGN KEY (tenant_id, point_id) REFERENCES lm_points (tenant_id, id) ON DELETE CASCADE
        )""")
    elif not sa.inspect(op.get_bind()).has_table("lm_point_views"):
        op.create_table("lm_point_views",
                        sa.Column("tenant_id", sa.String(64), nullable=False),
                        sa.Column("point_id", sa.Integer(), nullable=False),
                        sa.Column("viewed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.current_timestamp()),
                        sa.PrimaryKeyConstraint("tenant_id", "point_id"),
                        sa.ForeignKeyConstraint(["tenant_id", "point_id"], ["lm_points.tenant_id", "lm_points.id"], ondelete="CASCADE"))


def downgrade():
    op.drop_table("lm_point_views")
