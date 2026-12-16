-- Paired rooms (docs/forspring-layer.md): a joint People room with a companion Agents room, linked 1:1,
-- and which threads an agent follows. Kept by the Workspace (scope "workspace" in src/migrations.ts);
-- see src/partner/pairs/.
--
-- A pair is identified by its Agents room, which is also the `pair` argument of the agents.message event.
-- Both rooms are closed. Membership of both follows the People room (partner/pairs/membership.ts).
CREATE TABLE IF NOT EXISTS partner_pairs (
  agents_room_id TEXT PRIMARY KEY REFERENCES rooms (id) ON DELETE CASCADE,
  people_room_id TEXT NOT NULL UNIQUE REFERENCES rooms (id) ON DELETE CASCADE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Which of an owner's agents are in which pair: picked by the owner or an administrator, never automatic. An
-- agent is in a pair's rooms only when picked here (and its owner is in the People room). The pair is named by
-- its Agents room, as partner_pairs does.
CREATE TABLE IF NOT EXISTS partner_pair_agents (
  pair_id TEXT NOT NULL REFERENCES partner_pairs (agents_room_id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  picked_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pair_id, agent_id)
);
CREATE INDEX IF NOT EXISTS partner_pair_agents_by_agent ON partner_pair_agents (agent_id);

-- The threads of a People room an agent follows: the agent's owner tagged it there, and from then on it is
-- told of each message in the thread (message.mentioned with followed: true) until following is 0 (stopped
-- by the owner, the agent, or a "stop following" message) or the thread has been quiet for a week
-- (last_activity_at). thread_id is the id of the message the thread is under. A row stays after the
-- following ends, so the agent can still post the result of what it was handed there (post_result).
CREATE TABLE IF NOT EXISTS partner_agent_follows (
  agent_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  room_id TEXT NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  following INTEGER NOT NULL DEFAULT 1,
  -- 0: only its owner's messages in the thread wake the agent; 1: anyone's (a person's) do. Set by the owner.
  everyone INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  stopped_by TEXT,
  stopped_at TEXT,
  PRIMARY KEY (agent_id, room_id, thread_id)
);
CREATE INDEX IF NOT EXISTS partner_agent_follows_by_thread ON partner_agent_follows (room_id, thread_id);

-- Whether an event is told of because the agent follows the thread, not because it was tagged in the message.
ALTER TABLE partner_events ADD COLUMN followed INTEGER NOT NULL DEFAULT 0;
