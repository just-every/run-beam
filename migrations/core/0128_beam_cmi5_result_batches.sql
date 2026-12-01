ALTER TABLE beam_cmi5_statements ADD COLUMN result_batch TEXT;
CREATE INDEX beam_cmi5_statement_uuid ON beam_cmi5_statements(id COLLATE NOCASE);
