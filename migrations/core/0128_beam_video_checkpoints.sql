CREATE TABLE beam_video_checkpoints (
  assignment_id TEXT NOT NULL REFERENCES beam_assignments(id),
  lesson_revision_id TEXT NOT NULL REFERENCES beam_lesson_revisions(id),
  block_position INTEGER NOT NULL CHECK (block_position >= 0),
  position_ms INTEGER NOT NULL CHECK (position_ms >= 0),
  PRIMARY KEY (assignment_id, lesson_revision_id, block_position)
);
