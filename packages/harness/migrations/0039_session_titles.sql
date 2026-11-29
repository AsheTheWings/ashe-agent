ALTER TABLE sessions ADD COLUMN title TEXT;
ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'auto' CHECK (title_source IN ('auto', 'user', 'agent'));
ALTER TABLE sessions ADD COLUMN title_updated_turn INTEGER NOT NULL DEFAULT 0;
