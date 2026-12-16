import type { Db } from "../../db";
import { membershipPolicy, type EventDetails, type EventPolicy, type MakeEventPolicy } from "../events/policy";
import type { AgentId, EventMessage, EventName } from "../events/types";
import { PairStore } from "./store";

// Who hears of what in paired rooms (docs/forspring-layer.md), supplied to MCP Events with `setEventPolicy`:
//
// - People tab: an agent hears of a message only when its OWNER tags it (message.mentioned), when the
//   owner's tag carries a job for the Agents tab (task.handoff), or, once tagged in a thread, of each later
//   message there by its owner (message.mentioned, followed: true), or by any person where the owner chose
//   that, until stopped or the thread has been quiet for a week. What anyone else writes of an agent's name
//   is text, and no event. Agents and bots (webhook bots, Ember's AI) never wake a follower.
// - Agents tab: every agent in the room hears every message and thread reply (agents.message).
// - Anywhere else: what the default policy says.
//
// Membership still decides first: the events layer asks `isMember` itself, whatever this says. This policy
// only reads: what a message does to the threads agents follow is `PairsLayer.observe`'s, which runs for
// every message whether or not any app is connected.

/** What an owner says in a thread to stop its agent following it, as a message to the agent. */
const STOP_FOLLOWING = /\bstop\s+following\b/i;
const SHORT = 120;

/** Whether `text` names `name`, as a word or words of its own. */
function names(text: string, name: string): boolean {
  const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return escaped !== "" && new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Whether the owner's message is to its agent to stop following: short, and says so. */
export const stopsFollowing = (text: string) => text.length <= SHORT && STOP_FOLLOWING.test(text);

const decided = new WeakMap<EventMessage, Partial<Record<EventName, EventDetails>>>();

export const pairsPolicy: MakeEventPolicy = (db: Db): EventPolicy => {
  const base = membershipPolicy(db);
  const pairs = new PairStore(db);

  async function mentioned(message: EventMessage): Promise<AgentId[]> {
    const tagged = await base.eventRecipients(message, "message.mentioned");
    let followed: AgentId[] = [];
    // Only a person's words are followed: what an agent or a bot writes wakes no one through a thread.
    if (message.threadId !== undefined && !(await pairs.isMachine(message.senderId))) {
      followed = (await pairs.followersFor(message.roomId, message.threadId, message.senderId, message.at)).filter((id) => id !== message.senderId && !tagged.includes(id));
    }
    decided.set(message, { ...decided.get(message), "message.mentioned": { followed: new Set(followed), pair: null } });
    return [...tagged, ...followed];
  }

  async function handoffs(message: EventMessage, agentsRoomId: string): Promise<AgentId[]> {
    const tagged = await base.eventRecipients(message, "message.mentioned");
    if (tagged.length === 0) return [];
    const others = await db.all<{ id: AgentId; name: string }>(
      `SELECT users.id, users.name FROM memberships JOIN users ON users.id = memberships.user_id AND users.owner_id IS NOT NULL WHERE memberships.room_id = ?`,
      agentsRoomId,
    );
    // A job for the Agents tab: the owner's tag also names another agent that is there, to work it out with.
    const jobs = tagged.filter((agentId) => others.some((other) => other.id !== agentId && names(message.plainText, other.name)));
    if (jobs.length > 0) decided.set(message, { ...decided.get(message), "task.handoff": { followed: new Set(), pair: agentsRoomId } });
    return jobs;
  }

  return {
    async eventRecipients(message, type) {
      const where = await pairs.byRoom(message.roomId);
      if (!where) return base.eventRecipients(message, type);
      if (where.tab === "agents") return type === "agents.message" ? agentMembers(db, message.roomId) : [];
      if (type === "message.mentioned") return mentioned(message);
      if (type === "task.handoff") return handoffs(message, where.agentsRoomId);
      return [];
    },
    canSeeRoom: base.canSeeRoom,
    async agentsPairOf(roomId) {
      const where = await pairs.byRoom(roomId);
      return where?.tab === "agents" ? where.agentsRoomId : null;
    },
    eventDetails: (message, name) => decided.get(message)?.[name],
  };
};

/** The active agents that are members of `roomId`. */
async function agentMembers(db: Db, roomId: string): Promise<AgentId[]> {
  const rows = await db.all<{ user_id: AgentId }>(`SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = 0 AND users.owner_id IS NOT NULL WHERE memberships.room_id = ? ORDER BY memberships.user_id`, roomId);
  return rows.map((row) => row.user_id);
}
