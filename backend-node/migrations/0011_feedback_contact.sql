-- Application-owned contact configuration is independent of learner settings
-- and tenants. Operators may configure it through their existing DB access;
-- the user API intentionally exposes no contact mutation route.
CREATE TABLE lm_feedback_contacts (
  key VARCHAR(32) PRIMARY KEY CHECK (key='feedback'),
  email VARCHAR(254),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO lm_feedback_contacts(key,email) VALUES('feedback',NULL);
UPDATE lm_node_migrations SET revision='0011_feedback_contact' WHERE revision='0010_quiz_review';
