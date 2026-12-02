ALTER TABLE sync_state ADD COLUMN timeline_cutoff_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sync_state ADD COLUMN timeline_cutoff_dirty INTEGER NOT NULL DEFAULT 0;
