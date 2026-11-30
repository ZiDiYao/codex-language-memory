-- Explicit operator rollback only. Never run automatically on startup.
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('language-memory-schema',0));
DO $$ BEGIN
  IF (SELECT COUNT(*) FROM lm_node_migrations)<>1
      OR (SELECT revision FROM lm_node_migrations)<>'0012_quiz_context' THEN
    RAISE EXCEPTION 'Unsupported quiz context rollback revision';
  END IF;
END $$;
-- Old runtimes cannot enforce an example snapshot. Retire contextual in-flight
-- rounds before dropping that guard, retaining actual attempts/completions.
UPDATE lm_quiz_sessions SET state=CASE WHEN completed_at IS NOT NULL THEN 'complete' ELSE 'abandoned' END,
  updated_at=CURRENT_TIMESTAMP
WHERE state IN ('active','preparing') AND options ? 'difficulty';
CREATE OR REPLACE FUNCTION lm_quiz_complete_from_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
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
ALTER TABLE lm_quiz_questions DROP CONSTRAINT ck_lm_quiz_context_question, DROP COLUMN context_source;
ALTER TABLE lm_quiz_materials DROP CONSTRAINT ck_lm_quiz_context_material,
  DROP COLUMN context_version, DROP COLUMN context_source, DROP COLUMN context;
UPDATE lm_node_migrations SET revision='0011_feedback_contact' WHERE revision='0012_quiz_context';
COMMIT;
