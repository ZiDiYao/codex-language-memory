"""Add an independent favorite flag without changing learning evidence."""

from alembic import op
import sqlalchemy as sa


revision = "0002_point_favorite"
down_revision = "0001_remote_storage"
branch_labels = None
depends_on = None


def upgrade():
    if op.get_context().as_sql:
        op.execute("ALTER TABLE lm_points ADD COLUMN IF NOT EXISTS favorite BOOLEAN NOT NULL DEFAULT FALSE")
    elif "favorite" not in {column["name"] for column in sa.inspect(op.get_bind()).get_columns("lm_points")}:
        # The Node runtime can apply the equivalent column migration first.
        op.add_column("lm_points", sa.Column("favorite", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade():
    op.drop_column("lm_points", "favorite")
