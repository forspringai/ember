import type { Db } from "../../db";
import { ACTIVE } from "../../workspace-store";
import type { AgentId, EventMessage, EventName } from "./types";

// Who hears of what, and what each may see: the two decisions MCP Events leaves to the rest of the
// product. This is the narrow interface the partner role (agents with an owner and the wall) and the
// paired rooms (who is tagged, and which room is an Agents tab) replace or extend, with `setEventPolicy`.
// The default goes by room membership alone, which is also the least any replacement may allow:
//
// - `eventRecipients(message, type)` says whom `message` is an event of `type` for.
// - `canSeeRoom(agentId, roomId)` says whether the agent may be told of anything in the room. It is
//   asked at every read of the log and before every webhook delivery, never once and trusted after.
// - `agentsPairOf(roomId)` says which pair a room is the Agents tab of, if it is one.

export interface EventPolicy {
  eventRecipients(message: EventMessage, type: EventName): Promise<AgentId[]>;
  canSeeRoom(agentId: AgentId, roomId: string): Promise<boolean>;
  agentsPairOf(roomId: string): Promise<string | null>;
}

/** Makes the policy that reads `db`. */
export type MakeEventPolicy = (db: Db) => EventPolicy;

const idsOf = (rows: Array<{ user_id: string }>) => rows.map((row) => row.user_id);

/** Membership alone: mentioned people and a DM's other people, who are active members of the room. */
export const membershipPolicy: MakeEventPolicy = (db) => ({
  async eventRecipients(message, type) {
    if (type === "message.mentioned") {
      if (message.mentionIds.length === 0) return [];
      return idsOf(
        await db.all<{ user_id: string }>(
          `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE}
             WHERE memberships.room_id = ? AND memberships.user_id <> ? AND memberships.user_id IN (SELECT value FROM json_each(?))`,
          message.roomId,
          message.senderId,
          JSON.stringify(message.mentionIds),
        ),
      );
    }
    if (type === "message.direct") {
      if (message.roomKind !== "direct") return [];
      return idsOf(
        await db.all<{ user_id: string }>(
          `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE}
             WHERE memberships.room_id = ? AND memberships.user_id <> ?`,
          message.roomId,
          message.senderId,
        ),
      );
    }
    // Which room is an Agents tab, and which message hands a job over, is the paired rooms' to say.
    return [];
  },
  async canSeeRoom(agentId, roomId) {
    const rows = await db.all(
      `SELECT 1 FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE} WHERE memberships.room_id = ? AND memberships.user_id = ?`,
      roomId,
      agentId,
    );
    return rows.length > 0;
  },
  async agentsPairOf() {
    return null;
  },
});

let make: MakeEventPolicy = membershipPolicy;

/** Replaces the policy, for the partner role and the paired rooms; with nothing, back to membership alone. */
export function setEventPolicy(replacement: MakeEventPolicy = membershipPolicy): void {
  make = replacement;
}

export const eventPolicy = (db: Db): EventPolicy => make(db);

/** Whether an app connected with `scopes` reaches a room of `kind`: open rooms, and with "private" the rest. */
export const reaches = (scopes: readonly string[], kind: string | null) => kind === "open" || scopes.includes("private");
