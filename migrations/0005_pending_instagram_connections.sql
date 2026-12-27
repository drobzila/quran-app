PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS pending_instagram_connections (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  encrypted_payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
