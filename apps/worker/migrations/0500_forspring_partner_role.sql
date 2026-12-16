-- The partner role and the accounts that belong to a person, kept by the Workspace (scope "workspace" in
-- src/migrations.ts), as a layer beside Ember's own tables (docs/forspring-layer.md).
--
-- A partner is a member who sees only the rooms they're in and the people they share a room with. They
-- are given no automatic memberships: `rooms_picked` is 1 for them, as it is for a chat bot kept to the
-- rooms an administrator picked, so every statement that puts someone in the open rooms leaves them out.
-- `partner` is 1 for a partner, and for an account that belongs to one (`owner_id`), so that an owned
-- account is kept apart exactly as its owner is. 0 for everyone else.
ALTER TABLE users ADD COLUMN partner INTEGER NOT NULL DEFAULT 0;

-- The person an account belongs to, as an AI app that connects to Ember through Outside AI as its own
-- account: null for people. An owned account sees what its owner sees.
ALTER TABLE users ADD COLUMN owner_id TEXT REFERENCES users (id);
CREATE INDEX IF NOT EXISTS index_users_on_owner_id ON users (owner_id) WHERE owner_id IS NOT NULL;

-- The email addresses an administrator invited as partners, which whoever joins with one becomes. Kept
-- before the invitation is sent, so that no one can join as an ordinary member in between.
CREATE TABLE IF NOT EXISTS partner_invitations (
  email_address TEXT PRIMARY KEY,
  invited_by TEXT NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL
);
