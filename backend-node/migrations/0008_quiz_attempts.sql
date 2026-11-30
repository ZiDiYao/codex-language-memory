-- Actual Quiz results are independent of vocabulary, encounters and FSRS state.
-- A missing/blank legacy answer is never interpreted as "I don't know".
ALTER TABLE lm_quiz_questions
  ADD COLUMN answer_kind VARCHAR(12) CHECK (answer_kind IN ('typed','unknown'));
UPDATE lm_quiz_questions SET answer_kind='typed' WHERE answered_at IS NOT NULL;
ALTER TABLE lm_quiz_questions ADD CONSTRAINT uq_lm_quiz_question_owned_link
  UNIQUE (tenant_id,session_id,id,point_id);
CREATE TABLE lm_quiz_attempts (
  id BIGSERIAL PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL,
  point_id INTEGER NOT NULL,
  session_id UUID NOT NULL,
  question_id UUID NOT NULL,
  request_id VARCHAR(100) NOT NULL,
  fingerprint VARCHAR(64) NOT NULL,
  answer_kind VARCHAR(12) NOT NULL CHECK (answer_kind IN ('typed','unknown')),
  answer TEXT,
  outcome VARCHAR(12) NOT NULL CHECK (outcome IN ('correct','incorrect','unknown')),
  knowledge_rank SMALLINT GENERATED ALWAYS AS (
    CASE outcome WHEN 'unknown' THEN 0 WHEN 'incorrect' THEN 1 ELSE 2 END
  ) STORED,
  source JSONB NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,point_id) REFERENCES lm_points(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,session_id) REFERENCES lm_quiz_sessions(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,session_id,question_id,point_id)
    REFERENCES lm_quiz_questions(tenant_id,session_id,id,point_id) ON DELETE CASCADE,
  UNIQUE (tenant_id,question_id), UNIQUE (tenant_id,session_id,request_id),
  CHECK ((answer_kind='unknown' AND answer IS NULL AND outcome='unknown')
    OR (answer_kind='typed' AND answer IS NOT NULL AND outcome IN ('correct','incorrect')))
);
CREATE INDEX ix_lm_quiz_attempt_word ON lm_quiz_attempts(tenant_id,point_id,attempted_at DESC,id DESC);
CREATE INDEX ix_lm_quiz_attempt_session ON lm_quiz_attempts(tenant_id,session_id,question_id);
-- Preserve only definite actual old submissions, including their original time
-- and idempotency digest. No unknowns or learning evidence are manufactured.
INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,fingerprint,
  answer_kind,answer,outcome,source,attempted_at)
SELECT tenant_id,point_id,session_id,id,answer_request_id,answer_fingerprint,
  'typed',answer_value,CASE WHEN answer_correct THEN 'correct' ELSE 'incorrect' END,source,answered_at
FROM lm_quiz_questions
WHERE answered_at IS NOT NULL AND answer_correct IS NOT NULL AND answer_value IS NOT NULL
  AND answer_request_id IS NOT NULL AND answer_fingerprint IS NOT NULL
ORDER BY answered_at,tenant_id,session_id,ordinal,id;
-- During a rolling deployment a previous server can finish a real typed answer
-- after the backfill commits. It does not know answer_kind, so this narrow
-- compatibility trigger records that actual submission atomically. New typed
-- and unknown writes always set their explicit kind and use the normal insert.
CREATE FUNCTION lm_quiz_record_legacy_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO lm_quiz_attempts(tenant_id,point_id,session_id,question_id,request_id,fingerprint,
    answer_kind,answer,outcome,source,attempted_at)
  VALUES(NEW.tenant_id,NEW.point_id,NEW.session_id,NEW.id,NEW.answer_request_id,NEW.answer_fingerprint,
    'typed',NEW.answer_value,CASE WHEN NEW.answer_correct THEN 'correct' ELSE 'incorrect' END,NEW.source,NEW.answered_at)
  ON CONFLICT(tenant_id,question_id) DO NOTHING;
  RETURN NEW;
END
$$;
CREATE TRIGGER lm_quiz_legacy_attempt AFTER INSERT OR UPDATE ON lm_quiz_questions
FOR EACH ROW WHEN (NEW.answer_kind IS NULL AND NEW.answered_at IS NOT NULL
  AND NEW.answer_correct IS NOT NULL AND NEW.answer_value IS NOT NULL
  AND NEW.answer_request_id IS NOT NULL AND NEW.answer_fingerprint IS NOT NULL)
EXECUTE FUNCTION lm_quiz_record_legacy_attempt();
UPDATE lm_node_migrations SET revision='0008_quiz_attempts' WHERE revision='0007_quiz';
