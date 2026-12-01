-- LEARN-002: a course's template can set the default validity for new assignments.
ALTER TABLE beam_certificate_templates ADD COLUMN validity_days INTEGER
  CHECK (validity_days IS NULL OR (typeof(validity_days) = 'integer' AND validity_days BETWEEN 1 AND 9999));
