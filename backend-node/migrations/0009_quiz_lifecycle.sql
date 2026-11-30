-- Completion is an independent historical fact: deleting a word must not erase
-- a round the learner actually finished. Abandoned rounds retain real attempts.
ALTER TABLE lm_quiz_sessions DROP CONSTRAINT lm_quiz_sessions_state_check;
ALTER TABLE lm_quiz_sessions ADD CONSTRAINT lm_quiz_sessions_state_check
  CHECK (state IN ('active','complete','empty','preparing','abandoned'));
ALTER TABLE lm_quiz_sessions ADD COLUMN completed_at TIMESTAMPTZ;
ALTER TABLE lm_quiz_sessions ADD COLUMN completed_question_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lm_quiz_sessions ADD CONSTRAINT ck_lm_quiz_completion
  CHECK ((completed_at IS NULL AND completed_question_count=0)
    OR (completed_at IS NOT NULL AND completed_question_count>0));
CREATE INDEX ix_lm_quiz_completed ON lm_quiz_sessions(tenant_id,completed_at) WHERE completed_at IS NOT NULL;
CREATE INDEX ix_lm_quiz_attempt_activity ON lm_quiz_attempts(tenant_id,attempted_at);
-- Older rounds did not retain their initial sample size. A full requested,
-- contiguous and actually answered set is proof; a remaining answered prefix
-- after deletions, an underfilled round or a skip-only completion is not.
WITH proven AS (
  SELECT s.tenant_id,s.id,COUNT(q.id)::integer AS count,MAX(a.attempted_at) AS completed_at
  FROM lm_quiz_sessions s JOIN lm_quiz_questions q ON q.tenant_id=s.tenant_id AND q.session_id=s.id
  LEFT JOIN lm_quiz_attempts a ON a.tenant_id=q.tenant_id AND a.question_id=q.id
  WHERE s.state='complete' AND (s.options->>'count') ~ '^[1-9][0-9]?$'
  GROUP BY s.tenant_id,s.id
  HAVING COUNT(q.id)=(s.options->>'count')::integer AND COUNT(q.id) BETWEEN 1 AND 50
    AND MIN(q.ordinal)=0 AND MAX(q.ordinal)=COUNT(q.id)-1
    AND BOOL_AND(NOT q.skipped AND q.advanced) AND COUNT(a.id)=COUNT(q.id)
    AND MAX(a.attempted_at)<=clock_timestamp()
)
UPDATE lm_quiz_sessions s SET completed_at=p.completed_at,completed_question_count=p.count
FROM proven p WHERE s.tenant_id=p.tenant_id AND s.id=p.id;
-- Only an actual newly committed response may establish completion. Reads,
-- source invalidation and deletion never execute this trigger. This also covers
-- a previous server finishing a real answer during a rolling deployment.
CREATE FUNCTION lm_quiz_complete_from_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE available INTEGER; answered INTEGER;
BEGIN
  SELECT COUNT(q.id)::integer,COUNT(a.id)::integer INTO available,answered
  FROM lm_quiz_questions q JOIN lm_points p ON p.tenant_id=q.tenant_id AND p.id=q.point_id
  LEFT JOIN lm_quiz_attempts a ON a.tenant_id=q.tenant_id AND a.question_id=q.id
  WHERE q.tenant_id=NEW.tenant_id AND q.session_id=NEW.session_id AND NOT q.skipped
    AND q.source=jsonb_build_object('kind',p.kind,'language',p.language,'title',p.title,
      'meaning',p.meaning,'explanation',p.explanation,'note',p.note);
  IF available>0 AND answered=available THEN
    UPDATE lm_quiz_sessions SET completed_at=NEW.attempted_at,completed_question_count=available
    WHERE tenant_id=NEW.tenant_id AND id=NEW.session_id AND state='active' AND completed_at IS NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER lm_quiz_complete_from_attempt AFTER INSERT ON lm_quiz_attempts
FOR EACH ROW EXECUTE FUNCTION lm_quiz_complete_from_attempt();
UPDATE lm_node_migrations SET revision='0009_quiz_lifecycle' WHERE revision='0008_quiz_attempts';
