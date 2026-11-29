-- Quiz preparation and rounds belong to the authenticated tenant. None of these
-- rows are learning encounters or inferred FSRS/mastery evidence.
CREATE TABLE lm_quiz_materials (
  tenant_id VARCHAR(64) NOT NULL,
  point_id INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  source JSONB NOT NULL,
  state VARCHAR(12) NOT NULL CHECK (state IN ('ready','pending')),
  meaning TEXT NOT NULL,
  image_status VARCHAR(20) NOT NULL DEFAULT 'placeholder' CHECK (image_status='placeholder'),
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id,point_id),
  FOREIGN KEY (tenant_id,point_id) REFERENCES lm_points(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX ix_lm_quiz_material_ready ON lm_quiz_materials(tenant_id,state,point_id);
CREATE TABLE lm_quiz_sessions (
  id UUID PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL REFERENCES lm_tenants(id) ON DELETE CASCADE,
  request_id VARCHAR(100) NOT NULL,
  fingerprint VARCHAR(64) NOT NULL,
  options JSONB NOT NULL,
  state VARCHAR(12) NOT NULL CHECK (state IN ('active','complete','empty','preparing')),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id,id), UNIQUE (tenant_id,request_id)
);
CREATE INDEX ix_lm_quiz_resume ON lm_quiz_sessions(tenant_id,state,updated_at DESC);
CREATE TABLE lm_quiz_questions (
  id UUID PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  session_id UUID NOT NULL,
  point_id INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  source JSONB NOT NULL,
  mode VARCHAR(12) NOT NULL,
  modes JSONB NOT NULL,
  prompt JSONB NOT NULL,
  expected_answer TEXT NOT NULL,
  answer_value TEXT,
  answer_correct BOOLEAN,
  answer_request_id VARCHAR(100),
  answer_fingerprint VARCHAR(64),
  answered_at TIMESTAMPTZ,
  advanced BOOLEAN NOT NULL DEFAULT false,
  next_request_id VARCHAR(100),
  skipped BOOLEAN NOT NULL DEFAULT false,
  FOREIGN KEY (tenant_id,session_id) REFERENCES lm_quiz_sessions(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,point_id) REFERENCES lm_points(tenant_id,id) ON DELETE CASCADE,
  UNIQUE (tenant_id,session_id,ordinal),
  UNIQUE (tenant_id,session_id,answer_request_id),
  UNIQUE (tenant_id,session_id,next_request_id)
);
UPDATE lm_node_migrations SET revision='0007_quiz' WHERE revision='0006_point_views';
