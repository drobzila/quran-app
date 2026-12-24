-- Nasamat Studio foundation. Additive migration: preserves existing users, sessions,
-- OAuth connections, and statistics tables.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS creator_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT,
  locale TEXT NOT NULL DEFAULT 'ar',
  timezone TEXT NOT NULL DEFAULT 'Africa/Algiers',
  default_reciter TEXT,
  default_style TEXT NOT NULL DEFAULT 'midnight',
  default_aspect_ratio TEXT NOT NULL DEFAULT '9:16',
  default_resolution TEXT NOT NULL DEFAULT '1080x1920',
  auto_publish INTEGER NOT NULL DEFAULT 0 CHECK (auto_publish IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  daily_render_limit INTEGER,
  connected_account_limit INTEGER,
  storage_limit_bytes INTEGER,
  monthly_price_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO plans
  (id, name, daily_render_limit, connected_account_limit, storage_limit_bytes, monthly_price_minor, currency, is_active, created_at, updated_at)
VALUES
  ('free', 'Free', 3, 2, 1073741824, 0, 'USD', 1, unixepoch() * 1000, unixepoch() * 1000);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('trialing','active','past_due','cancelled','expired')),
  provider TEXT,
  provider_customer_id TEXT,
  provider_subscription_id TEXT,
  current_period_start INTEGER,
  current_period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0,1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS subscriptions_user_status_idx ON subscriptions(user_id, status);

CREATE TABLE IF NOT EXISTS usage_daily (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  renders_reserved INTEGER NOT NULL DEFAULT 0,
  renders_completed INTEGER NOT NULL DEFAULT 0,
  publishes_completed INTEGER NOT NULL DEFAULT 0,
  bytes_stored INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, usage_date)
);
CREATE INDEX IF NOT EXISTS usage_daily_date_idx ON usage_daily(usage_date);

CREATE TABLE IF NOT EXISTS render_jobs (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL DEFAULT 'quran' CHECK (content_type IN ('quran','hadith','adhkar','audio')),
  request_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','rendering','uploading','ready','failed','cancelled')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  output_asset_id TEXT,
  queue_message_id TEXT,
  error_code TEXT,
  error_message TEXT,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS render_jobs_user_created_idx ON render_jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS render_jobs_status_created_idx ON render_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  render_job_id TEXT REFERENCES render_jobs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('video','audio','image','thumbnail')),
  object_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  width INTEGER,
  height INTEGER,
  checksum TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('uploading','ready','deleted')),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS media_assets_user_created_idx ON media_assets(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS social_accounts (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('youtube','facebook','instagram','tiktok')),
  provider_account_id TEXT NOT NULL,
  display_name TEXT,
  username TEXT,
  avatar_url TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','needs_reauth','disconnected','review_required')),
  last_verified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, provider, provider_account_id)
);
CREATE INDEX IF NOT EXISTS social_accounts_user_provider_idx ON social_accounts(user_id, provider);

CREATE TABLE IF NOT EXISTS publish_jobs (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  social_account_id TEXT REFERENCES social_accounts(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('youtube','facebook','instagram','tiktok')),
  scheduled_at INTEGER NOT NULL,
  caption TEXT,
  title TEXT,
  privacy_level TEXT,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','queued','publishing','published','failed','cancelled','needs_reauth','review_required')),
  external_post_id TEXT,
  external_url TEXT,
  idempotency_key TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, provider, idempotency_key)
);
CREATE INDEX IF NOT EXISTS publish_jobs_due_idx ON publish_jobs(status, scheduled_at);
CREATE INDEX IF NOT EXISTS publish_jobs_user_schedule_idx ON publish_jobs(user_id, scheduled_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_user_created_idx ON audit_events(user_id, created_at DESC);
