-- Additive preparation keeps legacy meaning-only rounds and core source v1.
-- A prepared NULL context means no honest saved sentence is available; it is
-- unavailable rather than an endless background-preparation promise.
ALTER TABLE lm_quiz_materials
  ADD COLUMN context_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN context_source JSONB,
  ADD COLUMN context TEXT,
  ADD CONSTRAINT ck_lm_quiz_context_material CHECK (
    (context_version=0 AND context_source IS NULL AND context IS NULL)
    OR (context_version>0 AND context_source IS NOT NULL AND jsonb_typeof(context_source)='array'));
ALTER TABLE lm_quiz_questions ADD COLUMN context_source JSONB,
  ADD CONSTRAINT ck_lm_quiz_context_question CHECK (context_source IS NULL OR jsonb_typeof(context_source)='array');
-- Only new contextual questions bind saved examples. Old questions have NULL
-- here and retain their original source comparison and completion behavior.
CREATE OR REPLACE FUNCTION lm_quiz_complete_from_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE available INTEGER; answered INTEGER;
BEGIN
  SELECT COUNT(q.id)::integer,COUNT(a.id)::integer INTO available,answered
  FROM lm_quiz_questions q JOIN lm_points p ON p.tenant_id=q.tenant_id AND p.id=q.point_id
  LEFT JOIN lm_quiz_attempts a ON a.tenant_id=q.tenant_id AND a.question_id=q.id
  WHERE q.tenant_id=NEW.tenant_id AND q.session_id=NEW.session_id AND NOT q.skipped
    AND q.source=jsonb_build_object('kind',p.kind,'language',p.language,'title',p.title,
      'meaning',p.meaning,'explanation',p.explanation,'note',p.note)
    AND (q.context_source IS NULL OR q.context_source=p.examples);
  IF available>0 AND answered=available THEN
    UPDATE lm_quiz_sessions SET completed_at=NEW.attempted_at,completed_question_count=available
    WHERE tenant_id=NEW.tenant_id AND id=NEW.session_id AND state='active' AND completed_at IS NULL;
  END IF;
  RETURN NEW;
END
$$;
UPDATE lm_node_migrations SET revision='0012_quiz_context' WHERE revision='0011_feedback_contact';
