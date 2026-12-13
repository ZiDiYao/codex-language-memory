-- Historical word-images.v1 cache schema before subject-verification policy.

CREATE TABLE lm_word_images (
  tenant_id VARCHAR(64) NOT NULL, point_id INTEGER NOT NULL,
  source_hash VARCHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','ready','not_needed','unavailable')),
  image JSONB, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lease_token UUID, lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(tenant_id,point_id),
  FOREIGN KEY(tenant_id,point_id) REFERENCES lm_points(tenant_id,id) ON DELETE CASCADE,
  CHECK((state='ready' AND image IS NOT NULL AND image->>'status'='ready') OR (state<>'ready' AND image IS NULL)),
  CHECK(image IS NULL OR octet_length(image::text)<=1572864),
  CHECK((state='processing' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (state<>'processing' AND lease_token IS NULL AND lease_until IS NULL))
);
CREATE INDEX ix_lm_word_image_retry ON lm_word_images(next_attempt_at,tenant_id,point_id)
  WHERE state IN ('pending','unavailable','processing');
CREATE INDEX ix_lm_word_image_ready ON lm_word_images(updated_at DESC) WHERE state='ready';
CREATE FUNCTION lm_word_image_clear_point() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(OLD.kind,OLD.language,OLD.title,OLD.sense_key,OLD.meaning)
    IS DISTINCT FROM ROW(NEW.kind,NEW.language,NEW.title,NEW.sense_key,NEW.meaning) THEN
    DELETE FROM lm_word_images WHERE tenant_id=OLD.tenant_id AND point_id=OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lm_word_image_point_changed AFTER UPDATE OF kind,language,title,sense_key,meaning ON lm_points
  FOR EACH ROW EXECUTE FUNCTION lm_word_image_clear_point();
CREATE FUNCTION lm_word_image_clear_disabled() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.settings->>'word_images_enabled'='false' THEN
    DELETE FROM lm_word_images WHERE tenant_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER lm_word_image_setting_changed AFTER UPDATE OF settings ON lm_tenants
  FOR EACH ROW EXECUTE FUNCTION lm_word_image_clear_disabled();
CREATE TABLE lm_word_image_migrations(schema_version VARCHAR(32) PRIMARY KEY);
INSERT INTO lm_word_image_migrations(schema_version) VALUES ('word-images.v1');
