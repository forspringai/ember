import type { SharedRoom, UserId } from "@ember/protocol";
import type { PairView, ThreadFollow } from "@ember/protocol/partner";
import { statement, type Db, type Statement } from "../../db";
import { ACTIVE } from "../../workspace-store";

// What the paired rooms keep (migrations/0502_forspring_paired_rooms.sql): which two rooms make a pair, and
// which threads an agent follows. All SQL here works on Durable Object SQLite and D1.

/** How long a thread may be quiet before the agents following it stop: a week. */
export const FOLLOW_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

/** Which tab of a pair a room is. */
export interface PairedRoom {
  pairId: string;
  peopleRoomId: string;
  agentsRoomId: string;
  tab: "people" | "agents";
}

export interface FollowRow {
  agent_id: UserId;
  room_id: string;
  thread_id: string;
  owner_id: UserId;
  following: number;
  started_at: string;
  last_activity_at: string;
}

const idsOf = (rows: Array<{ user_id: UserId }>) => rows.map((row) => row.user_id);

export class PairStore {
  constructor(private readonly db: Db) {}

  /** Which pair room `roomId` belongs to, and as which tab, or null. */
  async byRoom(roomId: string): Promise<PairedRoom | null> {
    const [row] = await this.db.all<{ people_room_id: string; agents_room_id: string }>(`SELECT people_room_id, agents_room_id FROM partner_pairs WHERE people_room_id = ?1 OR agents_room_id = ?1`, roomId);
    return row ? { pairId: row.agents_room_id, peopleRoomId: row.people_room_id, agentsRoomId: row.agents_room_id, tab: row.people_room_id === roomId ? "people" : "agents" } : null;
  }

  /** The pairs `userId` is in the People room of, all of them for `all`, with the People room's name. */
  async pairsOf(userId: UserId, all: boolean): Promise<PairView[]> {
    const rows = await this.db.all<{ people_room_id: string; agents_room_id: string; name: string }>(
      `SELECT partner_pairs.people_room_id, partner_pairs.agents_room_id, rooms.name FROM partner_pairs JOIN rooms ON rooms.id = partner_pairs.people_room_id
         WHERE ?2 = 1 OR EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = partner_pairs.people_room_id AND memberships.user_id = ?1)
         ORDER BY lower(rooms.name), partner_pairs.agents_room_id`,
      userId,
      all ? 1 : 0,
    );
    return rows.map((row) => ({ id: row.agents_room_id, name: row.name, peopleRoomId: row.people_room_id, agentsRoomId: row.agents_room_id }));
  }

  async pairById(pairId: string): Promise<PairedRoom | null> {
    const found = await this.byRoom(pairId);
    return found && found.agentsRoomId === pairId ? found : null;
  }

  /** The statements that link the two rooms. */
  link(peopleRoomId: string, agentsRoomId: string, createdBy: UserId, now: string): Statement {
    return statement(`INSERT INTO partner_pairs (agents_room_id, people_room_id, created_by, created_at) VALUES (?, ?, ?, ?)`, agentsRoomId, peopleRoomId, createdBy, now);
  }

  async unlink(pairId: string): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM partner_agent_follows WHERE room_id IN (SELECT people_room_id FROM partner_pairs WHERE agents_room_id = ?1)`, pairId),
      statement(`DELETE FROM partner_pairs WHERE agents_room_id = ?1`, pairId),
    ]);
  }

  /** A room as the sidebar shows it, or null. */
  async roomOf(roomId: string): Promise<SharedRoom | null> {
    const [row] = await this.db.all<{ id: string; kind: SharedRoom["kind"]; name: string; icon: SharedRoom["icon"] }>(`SELECT id, kind, name, icon FROM rooms WHERE id = ? AND kind <> 'direct'`, roomId);
    return row ?? null;
  }

  /** The members of `roomId` that belong to no one: people, and whatever else was put there that is no one's agent. */
  async peopleIn(roomId: string): Promise<UserId[]> {
    return idsOf(
      await this.db.all<{ user_id: UserId }>(
        `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id WHERE memberships.room_id = ? AND users.owner_id IS NULL ORDER BY memberships.user_id`,
        roomId,
      ),
    );
  }

  /** The active agents (accounts that belong to a person) of the people `ownerIds` names. */
  async agentsOf(ownerIds: readonly UserId[]): Promise<UserId[]> {
    if (ownerIds.length === 0) return [];
    return idsOf(
      await this.db.all<{ user_id: UserId }>(
        `SELECT id AS user_id FROM users WHERE owner_id IN (SELECT value FROM json_each(?)) AND status = ${ACTIVE} ORDER BY id`,
        JSON.stringify(ownerIds),
      ),
    );
  }

  /** Everyone who is a member of `roomId`. */
  async membersOf(roomId: string): Promise<UserId[]> {
    return idsOf(await this.db.all<{ user_id: UserId }>(`SELECT user_id FROM memberships WHERE room_id = ? ORDER BY user_id`, roomId));
  }

  /** The active agents that are members of `roomId`. */
  async agentMembers(roomId: string): Promise<UserId[]> {
    return idsOf(
      await this.db.all<{ user_id: UserId }>(
        `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE} AND users.owner_id IS NOT NULL WHERE memberships.room_id = ? ORDER BY memberships.user_id`,
        roomId,
      ),
    );
  }

  /** Which of `ids` are active people with no owner, who can be the people of a pair. */
  async activePeople(ids: readonly UserId[]): Promise<UserId[]> {
    if (ids.length === 0) return [];
    return idsOf(await this.db.all<{ user_id: UserId }>(`SELECT id AS user_id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND status = ${ACTIVE} AND owner_id IS NULL AND role <> 2 AND guest = 0`, JSON.stringify(ids)));
  }

  /** Whether `userId` is a member of `roomId`. */
  async isMember(roomId: string, userId: UserId): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?`, roomId, userId)).length > 0;
  }

  /** Who of `ids` owns the account, by id: the people of agents among them. */
  async ownersOf(ids: readonly UserId[]): Promise<Map<UserId, UserId>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.all<{ id: UserId; owner_id: UserId }>(`SELECT id, owner_id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND owner_id IS NOT NULL`, JSON.stringify(ids));
    return new Map(rows.map((row) => [row.id, row.owner_id]));
  }

  // The threads agents follow.

  /** Starts, or restarts, `agentId` following the thread, as its owner tagged it. */
  async follow(agentId: UserId, ownerId: UserId, roomId: string, threadId: string, at: string): Promise<void> {
    await this.db.run(
      `INSERT INTO partner_agent_follows (agent_id, room_id, thread_id, owner_id, following, started_at, last_activity_at) VALUES (?1, ?3, ?4, ?2, 1, ?5, ?5)
       ON CONFLICT (agent_id, room_id, thread_id) DO UPDATE SET following = 1, owner_id = excluded.owner_id, started_at = excluded.started_at, last_activity_at = excluded.last_activity_at, stopped_by = NULL, stopped_at = NULL`,
      agentId,
      ownerId,
      roomId,
      threadId,
      at,
    );
  }

  /** The agents following the thread now: still following, and the thread not quiet for a week as of `at`. */
  async followers(roomId: string, threadId: string, at: string): Promise<UserId[]> {
    return idsOf(
      await this.db.all<{ user_id: UserId }>(
        `SELECT agent_id AS user_id FROM partner_agent_follows WHERE room_id = ?1 AND thread_id = ?2 AND following = 1 AND last_activity_at > ?3`,
        roomId,
        threadId,
        new Date(Date.parse(at) - FOLLOW_QUIET_MS).toISOString(),
      ),
    );
  }

  /** Notes that the thread has activity, so the agents still following it keep doing so. */
  async touch(roomId: string, threadId: string, at: string): Promise<void> {
    await this.db.run(
      `UPDATE partner_agent_follows SET last_activity_at = ?3 WHERE room_id = ?1 AND thread_id = ?2 AND following = 1 AND last_activity_at > ?4 AND last_activity_at < ?3`,
      roomId,
      threadId,
      at,
      new Date(Date.parse(at) - FOLLOW_QUIET_MS).toISOString(),
    );
  }

  /** Stops the agents following the thread that `by` may stop (`agentId` and/or `ownerId` narrow it); answers how many stopped. */
  async stop(roomId: string, threadId: string, by: UserId, at: string, narrow: { agentId?: UserId; ownerId?: UserId }): Promise<number> {
    const stopped = await this.db.all<{ agent_id: UserId }>(
      `UPDATE partner_agent_follows SET following = 0, stopped_by = ?3, stopped_at = ?4
         WHERE room_id = ?1 AND thread_id = ?2 AND following = 1 AND (?5 IS NULL OR agent_id = ?5) AND (?6 IS NULL OR owner_id = ?6) RETURNING agent_id`,
      roomId,
      threadId,
      by,
      at,
      narrow.agentId ?? null,
      narrow.ownerId ?? null,
    );
    return stopped.length;
  }

  /** The row for `agentId` in a thread: the thread's room is given, or looked up by the thread alone. */
  async followOf(agentId: UserId, threadId: string, roomId?: string): Promise<FollowRow | null> {
    const [row] = await this.db.all<FollowRow>(
      `SELECT * FROM partner_agent_follows WHERE agent_id = ?1 AND thread_id = ?2 AND (?3 IS NULL OR room_id = ?3) ORDER BY started_at DESC LIMIT 1`,
      agentId,
      threadId,
      roomId ?? null,
    );
    return row ?? null;
  }

  /** The agents that follow a thread, with whom they belong to, for its panel. */
  async followsIn(roomId: string, threadId: string, at: string): Promise<ThreadFollow[]> {
    const quiet = new Date(Date.parse(at) - FOLLOW_QUIET_MS).toISOString();
    const rows = await this.db.all<FollowRow & { agent_name: string; owner_name: string }>(
      `SELECT f.*, a.name AS agent_name, o.name AS owner_name FROM partner_agent_follows AS f JOIN users AS a ON a.id = f.agent_id JOIN users AS o ON o.id = f.owner_id
         WHERE f.room_id = ? AND f.thread_id = ? ORDER BY a.name, a.id`,
      roomId,
      threadId,
    );
    return rows.map((row) => ({
      agent: { id: row.agent_id, name: row.agent_name },
      owner: { id: row.owner_id, name: row.owner_name },
      following: row.following === 1 && row.last_activity_at > quiet,
      lastActivityAt: row.last_activity_at,
    }));
  }
}
