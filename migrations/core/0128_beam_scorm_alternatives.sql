ALTER TABLE beam_course_revisions ADD COLUMN scorm_alternatives_json TEXT;
ALTER TABLE beam_assignments ADD COLUMN scorm_route TEXT CHECK (scorm_route IN ('scorm', 'native_alternative'));
