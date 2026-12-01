-- A publication can assign a subset of a fixed native quiz and carry forward
-- unchanged lesson progress from an exact earlier completion.
ALTER TABLE beam_assignments ADD COLUMN refresher_json TEXT;
