ALTER TABLE beam_video_checkpoints ADD COLUMN sample_writer TEXT;
ALTER TABLE beam_video_checkpoints ADD COLUMN sample_sequence INTEGER NOT NULL DEFAULT 0 CHECK (sample_sequence >= 0);
