ALTER TABLE sync_state ADD COLUMN active_episode_json TEXT;
ALTER TABLE sync_state ADD COLUMN active_episode_dirty INTEGER NOT NULL DEFAULT 0;
