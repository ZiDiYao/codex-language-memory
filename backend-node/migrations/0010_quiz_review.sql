-- Current missed items are a projection of actual Quiz history, independent of
-- vocabulary, encounters and FSRS. A later correct response clears membership
-- without removing its source point or any recorded attempt.
ALTER TABLE lm_quiz_attempts ADD CONSTRAINT uq_lm_quiz_attempt_owned_point
  UNIQUE (tenant_id,point_id,id);
CREATE TABLE lm_quiz_review_items (
  tenant_id VARCHAR(64) NOT NULL,
  point_id INTEGER NOT NULL,
  latest_attempt_id BIGINT NOT NULL,
  outcome VARCHAR(12) NOT NULL CHECK (outcome IN ('incorrect','unknown')),
  last_attempted_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id,point_id),
  FOREIGN KEY (tenant_id,point_id) REFERENCES lm_points(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,point_id,latest_attempt_id)
    REFERENCES lm_quiz_attempts(tenant_id,point_id,id) ON DELETE CASCADE
);
-- Rank all outcomes first: an earlier miss is not pending after a later correct
-- response. Equal timestamps follow the same immutable id tie-break as stats.
INSERT INTO lm_quiz_review_items(tenant_id,point_id,latest_attempt_id,outcome,last_attempted_at)
SELECT tenant_id,point_id,id,outcome,attempted_at FROM (
  SELECT DISTINCT ON (tenant_id,point_id) tenant_id,point_id,id,outcome,attempted_at
  FROM lm_quiz_attempts ORDER BY tenant_id,point_id,attempted_at DESC,id DESC
) latest WHERE outcome IN ('incorrect','unknown');
CREATE FUNCTION lm_quiz_update_review_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE latest lm_quiz_attempts%ROWTYPE;
BEGIN
  -- Normal API writes already serialize the tenant. This point-scoped lock
  -- additionally protects inserts from older servers and delayed imports.
  PERFORM pg_advisory_xact_lock(hashtextextended('quiz-review:'||NEW.tenant_id||':'||NEW.point_id::text,0));
  SELECT * INTO latest FROM lm_quiz_attempts
    WHERE tenant_id=NEW.tenant_id AND point_id=NEW.point_id
    ORDER BY attempted_at DESC,id DESC LIMIT 1;
  IF latest.outcome='correct' THEN
    DELETE FROM lm_quiz_review_items WHERE tenant_id=NEW.tenant_id AND point_id=NEW.point_id;
  ELSE
    INSERT INTO lm_quiz_review_items(tenant_id,point_id,latest_attempt_id,outcome,last_attempted_at)
    VALUES(latest.tenant_id,latest.point_id,latest.id,latest.outcome,latest.attempted_at)
    ON CONFLICT(tenant_id,point_id) DO UPDATE SET latest_attempt_id=EXCLUDED.latest_attempt_id,
      outcome=EXCLUDED.outcome,last_attempted_at=EXCLUDED.last_attempted_at;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER lm_quiz_update_review_item AFTER INSERT ON lm_quiz_attempts
FOR EACH ROW EXECUTE FUNCTION lm_quiz_update_review_item();
UPDATE lm_node_migrations SET revision='0010_quiz_review' WHERE revision='0009_quiz_lifecycle';
