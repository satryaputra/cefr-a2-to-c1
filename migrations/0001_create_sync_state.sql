-- Cloud Sync (Cloudflare D1, free plan) — issue #1
-- One row per sync code (syncId). The whole AppState is stored as JSON so the
-- existing normalizeAppState() logic stays the single source of truth for
-- validation on the client; the Worker only does a minimal shape check.
CREATE TABLE IF NOT EXISTS sync_states (
  sync_id TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_sync_states_updated_at ON sync_states (updated_at);
