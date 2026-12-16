import type { Db } from "../../db";
import { ACTIVE } from "../../workspace-store";
import type { AgentId, EventMessage, EventName } from "./types";

// Who hears of what, and what each may see: the two decisions MCP Events leaves to the rest of the
// product. This is the narrow interface the paired rooms replace or extend, with `setEventPolicy`.
// The default is safe: it fires nothing it cannot tie to the agent's owner, and it never lets in what
// membership keeps out, whatever a replacement says (`isMember`, which the events layer asks itself):
//
// - `eventRecipients(message, type)` says whom `message` is an event of `type` for.
// - `canSeeRoom(agentId, roomId)` says whether the agent may be told of anything in the room. It is
//   asked at every read of the log and before every webhook delivery, never once and trusted after, and
//   always together with `isMember`: a policy can narrow what membership allows, never widen it.
// - `agentsPairOf(roomId)` says which pair a room is the Agents tab of, if it is one.

export interface EventPolicy {
  eventRecipients(message: EventMessage, type: EventName): Promise<AgentId[]>;
  canSeeRoom(agentId: AgentId, roomId: string): Promise<boolean>;
  agentsPairOf(roomId: string): Promise<string | null>;
  /**
   * What `eventRecipients` just decided about `message` that the event carries: which of `name`'s
   * recipients hear it because they follow the thread (not because they were tagged in it), and the pair
   * the event concerns when it isn't the Agents tab's own. Optional, and read once `eventRecipients(message,
   * name)` has answered.
   */
  eventDetails?(message: EventMessage, name: EventName): EventDetails | undefined;
}

/** What an event carries besides its recipients: see `EventPolicy.eventDetails`. */
export interface EventDetails {
  followed: ReadonlySet<AgentId>;
  pair: string | null;
}

/** Makes the policy that reads `db`. */
export type MakeEventPolicy = (db: Db) => EventPolicy;

const idsOf = (rows: Array<{ user_id: string }>) => rows.map((row) => row.user_id);

/** Whether `agentId` is an active member of `roomId`: the floor under any policy. */
export async function isMember(db: Db, agentId: AgentId, roomId: string): Promise<boolean> {
  const rows = await db.all(
    `SELECT 1 FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE} WHERE memberships.room_id = ? AND memberships.user_id = ?`,
    roomId,
    agentId,
  );
  return rows.length > 0;
}

/**
 * Safe by default: an agent is told of a message only when the person who wrote it is the agent's owner
 * (`users.owner_id`), in a room it is a member of: mentioned in it (message.mentioned), or the other side
 * of a DM (message.direct). Nothing for a person with no owner, nor for what someone else says, and
 * nothing at all for agents.message and task.handoff, which the paired rooms say who gets.
 */
export const membershipPolicy: MakeEventPolicy = (db) => ({
  async eventRecipients(message, type) {
    if (type === "message.mentioned") {
      if (message.mentionIds.length === 0) return [];
      return idsOf(
        await db.all<{ user_id: string }>(
          `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE} AND users.owner_id = ?3
             WHERE memberships.room_id = ?1 AND memberships.user_id <> ?3 AND memberships.user_id IN (SELECT value FROM json_each(?2))`,
          message.roomId,
          JSON.stringify(message.mentionIds),
          message.senderId,
        ),
      );
    }
    if (type === "message.direct") {
      if (message.roomKind !== "direct") return [];
      return idsOf(
        await db.all<{ user_id: string }>(
          `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE} AND users.owner_id = ?2
             WHERE memberships.room_id = ?1 AND memberships.user_id <> ?2`,
          message.roomId,
          message.senderId,
        ),
      );
    }
    return [];
  },
  canSeeRoom: (agentId, roomId) => isMember(db, agentId, roomId),
  async agentsPairOf() {
    return null;
  },
});

let make: MakeEventPolicy = membershipPolicy;

/** Replaces the policy, for the paired rooms; with nothing, back to the default. */
export function setEventPolicy(replacement: MakeEventPolicy = membershipPolicy): void {
  make = replacement;
}

export const eventPolicy = (db: Db): EventPolicy => make(db);

/** Whether an app connected with `scopes` reaches a room of `kind`: open rooms, and with "private" the rest. */
export const reaches = (scopes: readonly string[], kind: string | null) => kind === "open" || scopes.includes("private");
