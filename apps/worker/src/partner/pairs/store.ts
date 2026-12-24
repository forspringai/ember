import type { SharedRoom, UserId } from "@ember/protocol";
import type { PairAgent, PairView, ThreadFollow } from "@ember/protocol/partner";
import { statement, type Db, type Statement } from "../../db";
import { ACTIVE } from "../../workspace-store";

// What the paired rooms keep (migrations/0502_forspring_paired_rooms.sql): which two rooms make a pair, which
// agents are picked for it, and which threads an agent follows. All SQL here works on Durable Object SQLite
// and D1.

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
  everyone: number;
  started_at: string;
  last_activity_at: string;
}

/** What a sync of a pair reads before it changes anything (`PairStore.pairState`). */
export interface PairState {
  /** Whether the two rooms are still a pair. */
  linked: boolean;
  peopleRoom: SharedRoom | null;
  agentsRoom: SharedRoom | null;
  /** Everyone in the People room, the people and bots of it (no one's agents), and the people alone. */
  peopleMembers: UserId[];
  everyone: UserId[];
  humans: UserId[];
  agentsMembers: UserId[];
  /** The active agents picked for the pair whose owners are among `humans`. */
  picked: UserId[];
  /** Whether the People room holds follows that `dropStrayFollows` would forget. */
  strayFollows: boolean;
}

/** What keeping an agent to its pairs (`PairsLayer.confine`) reads. */
export interface AgentState {
  /** Whose agent it is, if it is an active agent. */
  ownerId: UserId | null;
  roomsPicked: boolean;
  pairs: PairedRoom[];
  /** The rooms, not DMs, it is in. */
  rooms: string[];
  /** The DMs it is in that are not just it and its owner. */
  strayDirects: string[];
}

const idsOf = (rows: Array<{ user_id: UserId }>) => rows.map((row) => row.user_id);
const quietBefore = (at: string) => new Date(Date.parse(at) - FOLLOW_QUIET_MS).toISOString();
const pairOf = (row: { people_room_id: string; agents_room_id: string }): PairedRoom => ({ pairId: row.agents_room_id, peopleRoomId: row.people_room_id, agentsRoomId: row.agents_room_id, tab: "people" });

// The queries read on their own and in a batch with others.
const ROOM_OF = `SELECT id, kind, name, icon FROM rooms WHERE id = ? AND kind <> 'direct'`;
const MEMBERS_OF = `SELECT user_id FROM memberships WHERE room_id = ? ORDER BY user_id`;
const PEOPLE_IN = `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id WHERE memberships.room_id = ?1 AND users.owner_id IS NULL AND (?2 = 1 OR users.role <> 2) ORDER BY memberships.user_id`;
const PAIRS_PICKED_FOR = `SELECT partner_pairs.people_room_id, partner_pairs.agents_room_id FROM partner_pair_agents AS picks JOIN partner_pairs ON partner_pairs.agents_room_id = picks.pair_id WHERE picks.agent_id = ? ORDER BY partner_pairs.agents_room_id`;
const STRAY_FOLLOWS = `room_id = ?1 AND (
     NOT EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = partner_agent_follows.agent_id)
     OR NOT EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = partner_agent_follows.owner_id))`;

export class PairStore {
  constructor(private readonly db: Db) {}

  /** Which pair room `roomId` belongs to, and as which tab, or null. */
  async byRoom(roomId: string): Promise<PairedRoom | null> {
    const [row] = await this.db.all<{ people_room_id: string; agents_room_id: string }>(`SELECT people_room_id, agents_room_id FROM partner_pairs WHERE people_room_id = ?1 OR agents_room_id = ?1`, roomId);
    return row ? { pairId: row.agents_room_id, peopleRoomId: row.people_room_id, agentsRoomId: row.agents_room_id, tab: row.people_room_id === roomId ? "people" : "agents" } : null;
  }

  /** Every pair, as its two rooms. */
  async all(): Promise<PairedRoom[]> {
    const rows = await this.db.all<{ people_room_id: string; agents_room_id: string }>(`SELECT people_room_id, agents_room_id FROM partner_pairs ORDER BY agents_room_id`);
    return rows.map(pairOf);
  }

  /**
   * Everything a sync of `pair` reads before it changes anything, in one round trip: none of it depends on the
   * rest, and read together it is all as of one moment.
   */
  async pairState(pair: PairedRoom): Promise<PairState> {
    const [linked, people, agentsMembers, peopleRoom, agentsRoom, picked, strayFollows] = await this.db.batch([
      statement(`SELECT 1 FROM partner_pairs WHERE agents_room_id = ?1 AND people_room_id = ?2`, pair.agentsRoomId, pair.peopleRoomId),
      statement(
        `SELECT memberships.user_id, users.id IS NOT NULL AND users.owner_id IS NULL AS person, users.role FROM memberships LEFT JOIN users ON users.id = memberships.user_id WHERE memberships.room_id = ? ORDER BY memberships.user_id`,
        pair.peopleRoomId,
      ),
      statement(MEMBERS_OF, pair.agentsRoomId),
      statement(ROOM_OF, pair.peopleRoomId),
      statement(ROOM_OF, pair.agentsRoomId),
      statement(
        `SELECT users.id AS user_id FROM partner_pair_agents AS picks JOIN users ON users.id = picks.agent_id AND users.status = ${ACTIVE}
           WHERE picks.pair_id = ?1 AND users.owner_id IN (
             SELECT memberships.user_id FROM memberships JOIN users AS owners ON owners.id = memberships.user_id WHERE memberships.room_id = ?2 AND owners.owner_id IS NULL AND owners.role <> 2)
           ORDER BY users.id`,
        pair.pairId,
        pair.peopleRoomId,
      ),
      statement(`SELECT 1 FROM partner_agent_follows WHERE ${STRAY_FOLLOWS} LIMIT 1`, pair.peopleRoomId),
    ]);
    const members = people as Array<{ user_id: UserId; person: number; role: number | null }>;
    const everyone = members.filter((row) => row.person === 1);
    return {
      linked: linked!.length > 0,
      peopleRoom: (peopleRoom![0] as SharedRoom | undefined) ?? null,
      agentsRoom: (agentsRoom![0] as SharedRoom | undefined) ?? null,
      peopleMembers: idsOf(members),
      everyone: idsOf(everyone),
      humans: idsOf(everyone.filter((row) => row.role !== null && row.role !== 2)),
      agentsMembers: idsOf(agentsMembers as Array<{ user_id: UserId }>),
      picked: idsOf(picked as Array<{ user_id: UserId }>),
      strayFollows: strayFollows!.length > 0,
    };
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

  /** The statement that links the two rooms. */
  link(peopleRoomId: string, agentsRoomId: string, createdBy: UserId, now: string): Statement {
    return statement(`INSERT INTO partner_pairs (agents_room_id, people_room_id, created_by, created_at) VALUES (?, ?, ?, ?)`, agentsRoomId, peopleRoomId, createdBy, now);
  }

  async unlink(pairId: string): Promise<void> {
    await this.db.batch([
      statement(`DELETE FROM partner_agent_follows WHERE room_id IN (SELECT people_room_id FROM partner_pairs WHERE agents_room_id = ?1)`, pairId),
      statement(`DELETE FROM partner_pair_agents WHERE pair_id = ?1`, pairId),
      statement(`DELETE FROM partner_pairs WHERE agents_room_id = ?1`, pairId),
    ]);
  }

  /** A room as the sidebar shows it, or null. */
  async roomOf(roomId: string): Promise<SharedRoom | null> {
    const [row] = await this.db.all<SharedRoom>(ROOM_OF, roomId);
    return row ?? null;
  }

  /** The members of `roomId` that belong to no one: people, and whatever else was put there that is no one's agent. */
  async peopleIn(roomId: string, withBots = true): Promise<UserId[]> {
    return idsOf(await this.db.all<{ user_id: UserId }>(PEOPLE_IN, roomId, withBots ? 1 : 0));
  }

  /** The people of each of `roomIds`, bots left out (`peopleIn`), in one round trip. */
  async peopleInRooms(roomIds: readonly string[]): Promise<Map<string, UserId[]>> {
    if (roomIds.length === 0) return new Map();
    const rows = await this.db.batch(roomIds.map((roomId) => statement(PEOPLE_IN, roomId, 0)));
    return new Map(roomIds.map((roomId, i) => [roomId, idsOf(rows[i] as Array<{ user_id: UserId }>)]));
  }

  /** Which of `ids` are agents picked for some pair. */
  async pickedAmong(ids: readonly UserId[]): Promise<Set<UserId>> {
    if (ids.length === 0) return new Set();
    return new Set(idsOf(await this.db.all<{ user_id: UserId }>(`SELECT DISTINCT agent_id AS user_id FROM partner_pair_agents WHERE agent_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))));
  }

  /** The rooms (the Agents and People rooms of every pair) that `agentId` is picked for. */
  async pairRoomsOf(agentId: UserId): Promise<string[]> {
    return (await this.pairsPickedFor(agentId)).flatMap((pair) => [pair.peopleRoomId, pair.agentsRoomId]);
  }

  // The agents picked for pairs.

  /** The pairs `agentId` is picked for. */
  async pairsPickedFor(agentId: UserId): Promise<PairedRoom[]> {
    return (await this.db.all<{ people_room_id: string; agents_room_id: string }>(PAIRS_PICKED_FOR, agentId)).map(pairOf);
  }

  /** What keeping each of `agentIds` to its pairs reads, all in one round trip. */
  async agentStates(agentIds: readonly UserId[]): Promise<Map<UserId, AgentState>> {
    if (agentIds.length === 0) return new Map();
    const rows = await this.db.batch(
      agentIds.flatMap((agentId) => [
        statement(`SELECT owner_id, status, rooms_picked FROM users WHERE id = ?`, agentId),
        statement(PAIRS_PICKED_FOR, agentId),
        statement(`SELECT memberships.room_id FROM memberships JOIN rooms ON rooms.id = memberships.room_id AND rooms.kind <> 'direct' WHERE memberships.user_id = ?`, agentId),
        // The DMs that are not just it and its owner.
        statement(
          `SELECT memberships.room_id FROM memberships JOIN rooms ON rooms.id = memberships.room_id AND rooms.kind = 'direct'
             WHERE memberships.user_id = ?1 AND (SELECT count(*) FROM memberships AS m WHERE m.room_id = memberships.room_id) <> 2
                OR memberships.user_id = ?1 AND NOT EXISTS (SELECT 1 FROM memberships AS m WHERE m.room_id = memberships.room_id AND m.user_id = (SELECT owner_id FROM users WHERE id = ?1))`,
          agentId,
        ),
      ]),
    );
    const roomIds = (found: unknown[] | undefined) => (found as Array<{ room_id: string }>).map((row) => row.room_id);
    return new Map(
      agentIds.map((agentId, i) => {
        const [user, pairs, rooms, strayDirects] = rows.slice(4 * i, 4 * i + 4);
        const row = user![0] as { owner_id: UserId | null; status: number; rooms_picked: number } | undefined;
        const ownerId = row?.status === ACTIVE ? row.owner_id : null;
        return [agentId, { ownerId, roomsPicked: row?.rooms_picked === 1, pairs: (pairs as Array<{ people_room_id: string; agents_room_id: string }>).map(pairOf), rooms: roomIds(rooms), strayDirects: roomIds(strayDirects) }];
      }),
    );
  }

  async pick(pairId: string, agentId: UserId, by: UserId, now: string): Promise<void> {
    await this.db.run(`INSERT INTO partner_pair_agents (pair_id, agent_id, picked_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`, pairId, agentId, by, now);
  }

  async unpick(pairId: string, agentId: UserId): Promise<void> {
    await this.db.run(`DELETE FROM partner_pair_agents WHERE pair_id = ? AND agent_id = ?`, pairId, agentId);
  }

  /** The agents of the people `ownerIds` names, active, with who they belong to and whether each is picked for the pair. */
  async candidates(pairId: string, ownerIds: readonly UserId[]): Promise<PairAgent[]> {
    if (ownerIds.length === 0) return [];
    const rows = await this.db.all<{ id: UserId; name: string; owner_id: UserId; owner_name: string; picked: number }>(
      `SELECT users.id, users.name, owners.id AS owner_id, owners.name AS owner_name,
          EXISTS (SELECT 1 FROM partner_pair_agents AS picks WHERE picks.pair_id = ?1 AND picks.agent_id = users.id) AS picked
         FROM users JOIN users AS owners ON owners.id = users.owner_id AND owners.status = ${ACTIVE}
         WHERE users.status = ${ACTIVE} AND users.owner_id IN (SELECT value FROM json_each(?2)) ORDER BY lower(users.name), users.id`,
      pairId,
      JSON.stringify(ownerIds),
    );
    return rows.map((row) => ({ id: row.id, name: row.name, owner: { id: row.owner_id, name: row.owner_name }, picked: row.picked === 1 }));
  }

  /** Whose agent `agentId` is, if it is an active agent. */
  async ownerOf(agentId: UserId): Promise<UserId | null> {
    const [row] = await this.db.all<{ owner_id: UserId }>(`SELECT owner_id FROM users WHERE id = ? AND owner_id IS NOT NULL AND status = ${ACTIVE}`, agentId);
    return row?.owner_id ?? null;
  }

  /** Keeps the agent to picked rooms: no open-room grants from now on. */
  async keepToPickedRooms(agentId: UserId): Promise<void> {
    await this.db.run(`UPDATE users SET rooms_picked = 1 WHERE id = ?`, agentId);
  }

  // Membership.

  /** Everyone who is a member of `roomId`. */
  async membersOf(roomId: string): Promise<UserId[]> {
    return idsOf(await this.db.all<{ user_id: UserId }>(MEMBERS_OF, roomId));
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

  /** For each of `ids`, whether it is the agent `agentId`'s owner and whether it is a partner. */
  async senderInfo(agentId: UserId, ids: readonly UserId[]): Promise<Map<UserId, { fromOwner: boolean; isPartner: boolean }>> {
    if (ids.length === 0) return new Map();
    const owner = await this.ownerOf(agentId);
    const rows = await this.db.all<{ id: UserId; partner: number }>(`SELECT id, partner FROM users WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify([...new Set(ids)]));
    return new Map(rows.map((row) => [row.id, { fromOwner: owner === row.id, isPartner: row.partner === 1 }]));
  }

  /** Whether `userId` is a machine: an agent, or a bot (webhook bots and Ember's own AI among them). */
  async isMachine(userId: UserId): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM users WHERE id = ? AND (owner_id IS NOT NULL OR role = 2)`, userId)).length > 0;
  }

  /** The agents of `senderId` among `mentionIds`, active, that are members of `roomId`: the ones its owner tagged. */
  async taggedBy(roomId: string, senderId: UserId, mentionIds: readonly UserId[]): Promise<UserId[]> {
    if (mentionIds.length === 0) return [];
    return idsOf(
      await this.db.all<{ user_id: UserId }>(
        `SELECT memberships.user_id FROM memberships JOIN users ON users.id = memberships.user_id AND users.status = ${ACTIVE} AND users.owner_id = ?3
           WHERE memberships.room_id = ?1 AND memberships.user_id IN (SELECT value FROM json_each(?2))`,
        roomId,
        JSON.stringify(mentionIds),
        senderId,
      ),
    );
  }

  /** Forgets the follows of agents that are no longer in the People room `roomId`, or whose owner is not. */
  async dropStrayFollows(roomId: string): Promise<void> {
    await this.db.run(`DELETE FROM partner_agent_follows WHERE ${STRAY_FOLLOWS}`, roomId);
  }

  // The threads agents follow.

  /** Starts, or restarts, `agentId` following the thread, as its owner tagged it. Keeps the mode the owner chose. */
  async follow(agentId: UserId, ownerId: UserId, roomId: string, threadId: string, at: string): Promise<void> {
    await this.db.run(
      `INSERT INTO partner_agent_follows (agent_id, room_id, thread_id, owner_id, following, everyone, started_at, last_activity_at) VALUES (?1, ?3, ?4, ?2, 1, 0, ?5, ?5)
       ON CONFLICT (agent_id, room_id, thread_id) DO UPDATE SET everyone = CASE WHEN following = 1 THEN everyone ELSE 0 END, following = 1, owner_id = excluded.owner_id, started_at = excluded.started_at, last_activity_at = excluded.last_activity_at, stopped_by = NULL, stopped_at = NULL`,
      agentId,
      ownerId,
      roomId,
      threadId,
      at,
    );
  }

  /**
   * The agents following the thread now, still in the room: not stopped, the thread not quiet for a week as of
   * `at`, and for a message by `senderId` those it is for: its owner's always, anyone's where the owner chose that.
   */
  async followersFor(roomId: string, threadId: string, senderId: UserId, at: string): Promise<UserId[]> {
    return idsOf(
      await this.db.all<{ user_id: UserId }>(
        `SELECT f.agent_id AS user_id FROM partner_agent_follows AS f
           WHERE f.room_id = ?1 AND f.thread_id = ?2 AND f.following = 1 AND f.last_activity_at > ?3 AND (f.owner_id = ?4 OR f.everyone = 1)
             AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = f.room_id AND memberships.user_id = f.agent_id)`,
        roomId,
        threadId,
        quietBefore(at),
        senderId,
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
      quietBefore(at),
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

  /** Sets whether anyone's messages wake the agents following the thread that `ownerId` (or anyone, for null) may set; answers how many. */
  async setEveryone(roomId: string, threadId: string, everyone: boolean, ownerId: UserId | null): Promise<number> {
    const set = await this.db.all<{ agent_id: UserId }>(
      `UPDATE partner_agent_follows SET everyone = ?3 WHERE room_id = ?1 AND thread_id = ?2 AND following = 1 AND (?4 IS NULL OR owner_id = ?4) RETURNING agent_id`,
      roomId,
      threadId,
      everyone ? 1 : 0,
      ownerId,
    );
    return set.length;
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

  /** The agents that follow a thread, with whom they belong to, for its panel: only those, and owners, still in the room. */
  async followsIn(roomId: string, threadId: string, at: string): Promise<ThreadFollow[]> {
    const quiet = quietBefore(at);
    const rows = await this.db.all<FollowRow & { agent_name: string; owner_name: string }>(
      `SELECT f.*, a.name AS agent_name, o.name AS owner_name FROM partner_agent_follows AS f
         JOIN users AS a ON a.id = f.agent_id AND a.status = ${ACTIVE} JOIN users AS o ON o.id = f.owner_id AND o.status = ${ACTIVE}
         WHERE f.room_id = ?1 AND f.thread_id = ?2
           AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = f.agent_id)
           AND EXISTS (SELECT 1 FROM memberships WHERE memberships.room_id = ?1 AND memberships.user_id = f.owner_id)
         ORDER BY a.name, a.id`,
      roomId,
      threadId,
    );
    return rows.map((row) => ({
      agent: { id: row.agent_id, name: row.agent_name },
      owner: { id: row.owner_id, name: row.owner_name },
      following: row.following === 1 && row.last_activity_at > quiet,
      everyone: row.everyone === 1,
      lastActivityAt: row.last_activity_at,
    }));
  }
}
