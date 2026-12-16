-- MCP Events (extension io.modelcontextprotocol/events) for the AI apps connected to Ember
-- (scope "workspace" in src/migrations.ts); see src/partner/events/ and docs/forspring-layer.md.
--
-- partner_events is the log of what an app is told of, one row for each person it concerns (the
-- recipient), kept for a week: seq is the cursor a poll, a stream and a webhook resume from. A row holds
-- what the payload says, a short preview of the message and who, where and which it is, and nothing else:
-- the app reads the message itself with its own, walled, tools.
CREATE TABLE IF NOT EXISTS partner_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  recipient_id TEXT NOT NULL,
  name TEXT NOT NULL,
  -- For agents.message, the pair the Agents tab belongs to, which a subscription asks for by argument.
  pair TEXT,
  room_id TEXT NOT NULL,
  thread_id TEXT,
  message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  room_name TEXT,
  preview TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS partner_events_by_recipient ON partner_events (recipient_id, name, seq);
CREATE INDEX IF NOT EXISTS partner_events_by_age ON partner_events (created_at);
-- The Workspace may be told of a room's events again, so each is kept once.
CREATE UNIQUE INDEX IF NOT EXISTS partner_events_once ON partner_events (recipient_id, name, message_id);

-- partner_event_state: floor is the newest seq pruned, so a cursor before it is told it was truncated.
CREATE TABLE IF NOT EXISTS partner_event_state (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
INSERT OR IGNORE INTO partner_event_state (key, value) VALUES ('floor', 0);

-- A webhook subscription (events/subscribe): who (principal_id, through which connection_id, which ends
-- it when that does), where (url) and with which secret (sealed under SESSION_SECRET), for which events
-- (name and arguments, pair being the pair argument alone, for matching), up to which seq it has been
-- delivered or skipped (cursor), until when (expires_at, renewed by subscribing again) and how delivery is
-- going (attempts, next_attempt_at in milliseconds, gap when an event was dropped and the next delivery
-- says so, failed_since and last_error for deliveryStatus, drops in a row, active 0 once delivery has been
-- given up on).
CREATE TABLE IF NOT EXISTS partner_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  url TEXT NOT NULL,
  name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  pair TEXT,
  sealed_secret TEXT NOT NULL,
  cursor INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  gap INTEGER NOT NULL DEFAULT 0,
  drops INTEGER NOT NULL DEFAULT 0,
  failed_since TEXT,
  last_error TEXT,
  last_delivery_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (principal_id, url, name, arguments)
);
CREATE INDEX IF NOT EXISTS partner_event_subscriptions_by_principal ON partner_event_subscriptions (principal_id);

-- Endpoints that answered a challenge, once for each principal and address (the spec's verification).
CREATE TABLE IF NOT EXISTS partner_event_endpoints (
  principal_id TEXT NOT NULL,
  url TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (principal_id, url)
);
