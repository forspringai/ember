import type { MembersChange, SharedRoom, User, UserId } from "@ember/protocol";
import type { PairAgent, PairView, ThreadFollow } from "@ember/protocol/partner";
import type { Db } from "../../db";
import { sortableId } from "../../ids";
import type { RoomEvent } from "../../room-log";
import type { Wall } from "../wall";
import { stopsFollowing } from "./policy";
import { PairStore, type AgentState, type PairedRoom } from "./store";

// Paired rooms (docs/forspring-layer.md): a joint People room and a companion Agents room, linked 1:1,
// whose membership follows the People room's, the agents an owner or administrator picked for each, and the
// threads agents follow. The Workspace owns one of these and calls it at a few places (the hook table);
// everything else is here.

/** What the Workspace lends this layer: its storage, the wall, and the few room changes only it can make. */
export interface PairsHost {
  db: Db;
  wall: Wall;
  isAdministrator(userId: UserId): Promise<boolean>;
  /**
   * Puts `change.addedIds` in, and takes `change.removedIds` out of, the room `room`, as the room's settings
   * would, telling those it concerns. The caller already holds the Workspace's one-at-a-time lock.
   */
  changeMembers(room: SharedRoom, change: MembersChange): Promise<void>;
  /** Makes a closed room with `memberIds` in it, and tells them. */
  makeRoom(room: SharedRoom, creatorId: UserId, memberIds: UserId[]): Promise<void>;
  /** Whether `text` has a word Blocked words keeps out. */
  blockedWord(text: string): Promise<boolean>;
  /** Takes `userId` out of the DM `roomId` by their own choice, telling them. */
  leaveDirect(roomId: string, userId: UserId): Promise<void>;
  /** Has the Workspace's alarm run at `time` (milliseconds), where a failed sync is tried again. */
  wakeAt(time: number): Promise<void>;
}

/** What administrators and people ask of the pairs. */
export type PairCall =
  | { op: "pairs" }
  | { op: "pair-create"; name: string; memberIds: UserId[]; agentIds: UserId[] }
  | { op: "pair-unlink"; pairId: string }
  | { op: "pair-agents"; pairId: string }
  | { op: "pair-pick"; pairId: string; agentId: UserId; picked: boolean }
  | { op: "follows"; roomId: string; threadId: string }
  | { op: "stop-following"; roomId: string; threadId: string }
  | { op: "follow-mode"; roomId: string; threadId: string; everyone: boolean };

export type PairAnswer =
  | { ok: true; pairs: PairView[] }
  | { ok: true; pair: PairView }
  | { ok: true; unlinked: true }
  | { ok: true; agents: PairAgent[] }
  | { ok: true; picked: boolean }
  | { ok: true; follows: ThreadFollow[] }
  | { ok: true; stopped: number }
  | { ok: true; updated: number }
  | { ok: false; error: "forbidden" | "not found" | "not a person" | "pair refused" | "agent refused" | "name refused" };

/** What an agent's app asks, as the agent, through the MCP tools. */
export type AgentCall = { op: "stop"; threadId: string; roomId?: string } | { op: "result"; threadId: string; roomId?: string };

export type AgentAnswer = { ok: true; stopped: number } | { ok: true; peopleRoomId: string; agentsRoomId: string; threadId: string } | { ok: false; error: string };

export const PAIR_OPS = ["pairs", "pair-create", "pair-unlink", "pair-agents", "pair-pick", "follows", "stop-following", "follow-mode"] as const;
export const isPairCall = (call: { op: string }): call is PairCall => (PAIR_OPS as readonly string[]).includes(call.op);

const refused = (error: Extract<PairAnswer, { ok: false }>["error"]): PairAnswer => ({ ok: false, error });
const AGENTS_SUFFIX = " · agents";
/** How often the Workspace's alarm sets every pair's rooms right again, when nothing has asked it to sooner. */
const REPAIR_EVERY_MS = 10 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 1000;

export class PairsLayer {
  private readonly store: PairStore;
  /** The People rooms of the pairs, which a message is looked up in without a query; null until read, and again once a pair is made or unlinked. */
  private peopleRooms: Set<string> | null = null;
  /** When the pairs' rooms were last all set right, in milliseconds (the alarm and the Workspace's start do it). */
  repairedAt = 0;
  /** When a repair that failed may be tried again, in milliseconds: a minute after, however often the alarm runs meanwhile. */
  retryAt = 0;

  constructor(private readonly host: PairsHost) {
    this.store = new PairStore(host.db);
  }

  private async people(): Promise<Set<string>> {
    this.peopleRooms ??= new Set((await this.store.all()).map((pair) => pair.peopleRoomId));
    return this.peopleRooms;
  }

  /**
   * Notes what a People room's new messages do to the threads agents follow: the owner's tag starts a follow,
   * "stop following" ends it, and a message keeps its thread from going quiet. Called for every room's
   * events, whether or not any app is connected, and costs nothing for a room that is no People tab.
   */
  async observe(roomId: string, events: RoomEvent[]): Promise<void> {
    if (!(await this.people()).has(roomId)) return;
    for (const event of events) {
      const message = event.message;
      if ((event.kind !== "message" && event.kind !== "reply") || !message) continue;
      const thread = message.parentId ?? message.id;
      const tagged = await this.store.taggedBy(roomId, event.userId, message.mentionIds);
      const stopping = stopsFollowing(message.plainText);
      for (const agentId of tagged) {
        if (stopping) await this.store.stop(roomId, thread, event.userId, event.at, { agentId });
        else await this.store.follow(agentId, event.userId, roomId, thread, event.at);
      }
      if (message.parentId !== undefined) await this.store.touch(roomId, thread, event.at);
    }
  }

  /**
   * Whether an agent could be in the pairs whose People rooms are `rooms`: no two partners who share no room
   * are in them together, and when it is in more than one pair, either none has a partner or every one has
   * exactly the same partners (a partner's pair and an internal-only one on one agent would mix them).
   * `known` has the people of some of the rooms already; the others' are read.
   */
  private async roomsCompatible(rooms: ReadonlySet<string>, known: ReadonlyMap<string, UserId[]> = new Map()): Promise<boolean> {
    const read = await this.store.peopleInRooms([...rooms].filter((room) => !known.has(room)));
    const everyone = new Set<UserId>();
    const partnerSets = new Set<string>();
    for (const room of rooms) {
      const people = known.get(room) ?? read.get(room)!;
      for (const id of people) everyone.add(id);
      partnerSets.add(JSON.stringify(people.filter((id) => this.host.wall.isPartner(id)).toSorted()));
    }
    if (rooms.size > 1 && partnerSets.size > 1) return false;
    return !(await this.host.wall.refusesMembers(true, null, [...everyone]));
  }

  /** Whether `agentId` could be in the pairs it is picked for, with `extra` too. */
  private async compatible(agentId: UserId, extra: string | null): Promise<boolean> {
    const rooms = new Set((await this.store.pairsPickedFor(agentId)).map((pair) => pair.peopleRoomId));
    if (extra !== null) rooms.add(extra);
    return this.roomsCompatible(rooms);
  }

  /**
   * The agents of `picked` (picked for the pair whose People room's people are `humans`, and owned by one of them)
   * that may be in it now: compatible with the rest of their pairs. Agents in the same pairs are compared once.
   */
  private async wantedAgents(peopleRoomId: string, humans: UserId[], picked: ReadonlyMap<UserId, AgentState>): Promise<UserId[]> {
    const roomsOf = (state: AgentState) => new Set(state.pairs.map((pair) => pair.peopleRoomId));
    const others = new Set([...picked.values()].flatMap((state) => [...roomsOf(state)]).filter((room) => room !== peopleRoomId));
    const known = new Map([[peopleRoomId, humans], ...(await this.store.peopleInRooms([...others]))]);
    const compared = new Map<string, boolean>();
    const agents: UserId[] = [];
    for (const [agentId, state] of picked) {
      const rooms = roomsOf(state);
      const key = [...rooms].toSorted().join(" ");
      if (!compared.has(key)) compared.set(key, await this.roomsCompatible(rooms, known));
      if (compared.get(key)) agents.push(agentId);
    }
    return agents;
  }

  /**
   * Keeps `agentId`, which is in a pair, to the rooms of the pairs it is picked for: it is given no open
   * room from now on (`rooms_picked`, as a partner is), and leaves the rooms it was in beside them. `known` is
   * what it reads, when read already; answers whether it left a DM.
   */
  private async confine(agentId: UserId, known?: AgentState): Promise<boolean> {
    const state = known ?? (await this.store.agentStates([agentId])).get(agentId)!;
    if (!state.roomsPicked) await this.store.keepToPickedRooms(agentId);
    const keep = new Set(state.pairs.flatMap((pair) => [pair.peopleRoomId, pair.agentsRoomId]));
    for (const roomId of state.rooms.filter((id) => !keep.has(id))) {
      const room = await this.store.roomOf(roomId);
      if (room) await this.host.changeMembers(room, { addedIds: [], removedIds: [agentId] });
    }
    // Its DMs are only the one with its owner: no group, no one else's.
    if (state.ownerId === null) return false;
    for (const roomId of state.strayDirects) await this.host.leaveDirect(roomId, agentId);
    return state.strayDirects.length > 0;
  }

  /**
   * Whether putting `ids` in room `roomId` (null for one not made yet) is refused: an agent picked for a pair
   * is in its pairs' rooms and nowhere else, whoever asks.
   */
  async refusesAgents(roomId: string | null, ids: readonly UserId[]): Promise<boolean> {
    for (const agentId of await this.store.pickedAmong(ids)) if (roomId === null || !(await this.store.pairRoomsOf(agentId)).includes(roomId)) return true;
    return false;
  }

  /** The people of `people` a DM started by `starterId` may hold: an agent (an account that belongs to a person) only 1:1 with its owner. */
  async directMembers<T extends { id: UserId }>(starterId: UserId, people: T[]): Promise<T[]> {
    const owners = await this.store.ownersOf(people.map(({ id }) => id));
    if (owners.size === 0) return people;
    return people.filter(({ id }) => !owners.has(id) || (people.length === 1 && owners.get(id) === starterId));
  }

  /**
   * Brings the membership of the pair `roomId` belongs to in line with its People room: the people there and
   * the agents picked for the pair whose owners are there are in both rooms, and no one else, so that when
   * someone joins or leaves the People room they, and their picked agents, do in the Agents room. Does nothing
   * for a room that is in no pair. A failure is logged and tried again by the alarm: it never fails the change
   * that asked for it, which has been saved.
   */
  async sync(roomId: string): Promise<void> {
    try {
      await this.syncNow(roomId);
    } catch (error) {
      console.error("Could not bring a pair's rooms in step; the alarm tries again", error instanceof Error ? error.name : "");
      this.repairedAt = 0;
      await this.host.wakeAt(Date.now() + RETRY_AFTER_MS).catch(() => undefined);
    }
  }

  /**
   * As `sync`, but a failure fails it. `pair` is the pair `roomId` is in, when known. What it reads it reads up
   * front, in two round trips, and it writes only what changes: with nothing to change it changes nothing.
   */
  private async syncNow(roomId: string, pair?: PairedRoom): Promise<void> {
    const where = pair ?? (await this.store.byRoom(roomId));
    if (!where) return;
    const state = await this.store.pairState(where);
    if (!state.linked) return;
    const picked = await this.store.agentStates(state.picked);
    const agents = await this.wantedAgents(where.peopleRoomId, state.humans, picked);
    const rooms = [
      { id: where.peopleRoomId, shared: state.peopleRoom, have: state.peopleMembers, people: state.everyone },
      // A bot of the People room stays there, and is not mirrored into the Agents tab.
      { id: where.agentsRoomId, shared: state.agentsRoom, have: state.agentsMembers, people: state.humans },
    ];
    let peopleChanged = false;
    for (const room of rooms) {
      if (room.shared?.kind !== "closed") continue;
      const wanted = new Set([...room.people, ...agents]);
      const have = new Set(room.have);
      const addedIds = [...wanted].filter((id) => !have.has(id));
      const removedIds = [...have].filter((id) => !wanted.has(id));
      if (addedIds.length === 0 && removedIds.length === 0) continue;
      await this.host.changeMembers(room.shared, { addedIds, removedIds });
      if (room.id === where.peopleRoomId) peopleChanged = true;
      // People hear only mentions of the Agents tab: agent chatter buzzes no phone.
      if (room.id === where.agentsRoomId && addedIds.length > 0) {
        await this.host.db.run(`UPDATE memberships SET involvement = 'mentions' WHERE room_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND involvement = 'everything'`, room.id, JSON.stringify(addedIds));
      }
    }
    // What an agent that left followed, or whose owner left, is forgotten.
    if (peopleChanged || state.strayFollows) await this.store.dropStrayFollows(where.peopleRoomId);
    // An agent leaving a DM can make another's DMs right, so after one has, the next agent's are read again.
    let leftDirect = false;
    for (const agentId of agents) if (await this.confine(agentId, leftDirect ? undefined : picked.get(agentId))) leftDirect = true;
  }

  /**
   * Sets every pair's rooms right, each in a turn of its own (`inTurn`), at most every ten minutes unless `force`: for the
   * Workspace's start and alarm. Idempotent. When any of it fails, the rest still goes on, and the alarm tries it all
   * again a minute later, and no sooner.
   */
  async repair(force = false, inTurn: (change: () => Promise<void>) => Promise<void> = (change) => change()): Promise<void> {
    const now = Date.now();
    if (!force && now - this.repairedAt < REPAIR_EVERY_MS) {
      // There's one alarm: one set for something sooner took the place of the next repair's, which is set again.
      if ((await this.people()).size > 0) await this.host.wakeAt(this.repairedAt + REPAIR_EVERY_MS).catch(() => undefined);
      return;
    }
    // An alarm set for another reason doesn't try a failed repair again before its minute is up.
    if (!force && now < this.retryAt) return this.host.wakeAt(this.retryAt).catch(() => undefined);
    this.repairedAt = now;
    let failed = false;
    const pairs = await this.store.all().catch((error) => (console.error("Could not read the pairs to repair them", error instanceof Error ? error.name : ""), null));
    // While there are pairs, the alarm comes back to do this again: set first, so that it does when the Workspace stops halfway too.
    if (pairs !== null && pairs.length > 0) await this.host.wakeAt(now + REPAIR_EVERY_MS).catch(() => undefined);
    for (const pair of pairs ?? []) {
      await inTurn(() => this.syncNow(pair.peopleRoomId, pair)).catch((error) => {
        failed = true;
        console.error("Could not repair a pair's rooms", error instanceof Error ? error.name : "");
      });
    }
    if (pairs === null || failed) {
      this.repairedAt = 0;
      this.retryAt = Date.now() + RETRY_AFTER_MS;
      await this.host.wakeAt(this.retryAt).catch(() => undefined);
    }
  }

  /** Whether the room is in a pair, which can't then be deleted or opened to everyone. */
  async isPaired(roomId: string): Promise<boolean> {
    return (await this.store.byRoom(roomId)) !== null;
  }

  /**
   * `people` as `viewerId` may tag them in room `roomId`: in the People tab of a pair an agent is offered
   * only to its owner. Anywhere else, everyone.
   */
  async taggable<T extends { id: UserId }>(roomId: string | null, viewerId: UserId, people: T[]): Promise<T[]> {
    if (roomId === null || people.length === 0) return people;
    if (!(await this.people()).has(roomId)) return people;
    const owners = await this.store.ownersOf(people.map(({ id }) => id));
    return people.filter(({ id }) => !owners.has(id) || owners.get(id) === viewerId);
  }

  /** Answers `call` from `user`, whom the Workspace has signed in. */
  async answer(user: User, call: PairCall): Promise<PairAnswer> {
    const administrator = await this.host.isAdministrator(user.id);
    switch (call.op) {
      case "pairs":
        return { ok: true, pairs: await this.store.pairsOf(user.id, administrator) };
      case "pair-create":
        return administrator ? this.create(user, call) : refused("forbidden");
      case "pair-unlink": {
        if (!administrator) return refused("forbidden");
        if (!(await this.store.pairById(call.pairId))) return refused("not found");
        await this.store.unlink(call.pairId);
        this.peopleRooms = null;
        return { ok: true, unlinked: true };
      }
      case "pair-agents": {
        const pair = await this.store.pairById(call.pairId);
        if (!pair || (!administrator && !(await this.store.isMember(pair.peopleRoomId, user.id)))) return refused("not found");
        const owners = administrator ? await this.store.peopleIn(pair.peopleRoomId) : [user.id];
        return { ok: true, agents: await this.store.candidates(pair.pairId, owners) };
      }
      case "pair-pick":
        return this.pick(user, administrator, call);
      case "follows":
      case "stop-following":
      case "follow-mode": {
        // A thread's followers are told to those in its room, and no one else.
        if (!(await this.store.isMember(call.roomId, user.id)) || !(await this.people()).has(call.roomId)) return refused("not found");
        const now = new Date().toISOString();
        if (call.op === "follows") return { ok: true, follows: await this.store.followsIn(call.roomId, call.threadId, now) };
        if (call.op === "follow-mode") return { ok: true, updated: await this.store.setEveryone(call.roomId, call.threadId, call.everyone, user.id) };
        return { ok: true, stopped: await this.store.stop(call.roomId, call.threadId, user.id, now, administrator ? {} : { ownerId: user.id }) };
      }
    }
  }

  private async create(user: User, call: Extract<PairCall, { op: "pair-create" }>): Promise<PairAnswer> {
    // The administrator is in it only if they name themselves.
    const memberIds = [...new Set(call.memberIds)];
    const people = await this.store.activePeople(memberIds);
    if (people.length !== memberIds.length) return refused("not a person");
    if (await this.host.blockedWord(call.name)) return refused("name refused");
    if (await this.host.wall.refusesMembers(true, null, people)) return refused("pair refused");
    for (const agentId of call.agentIds) {
      const owner = await this.store.ownerOf(agentId);
      if (owner === null || !people.includes(owner)) return refused("agent refused");
      // As a pair of these people would be: a room of its own, which the others are compared with.
      const rooms = new Set((await this.store.pairsPickedFor(agentId)).map((pair) => pair.peopleRoomId));
      if (!(await this.roomsCompatibleWith(rooms, people))) return refused("agent refused");
    }
    const peopleRoom: SharedRoom = { id: sortableId(), kind: "closed", name: call.name, icon: null };
    const agentsRoom: SharedRoom = { id: sortableId(), kind: "closed", name: `${call.name}${AGENTS_SUFFIX}`, icon: null };
    const everyone = [...people, ...call.agentIds];
    await this.host.makeRoom(peopleRoom, user.id, everyone);
    await this.host.makeRoom(agentsRoom, user.id, everyone);
    const now = new Date().toISOString();
    await this.host.db.batch([this.store.link(peopleRoom.id, agentsRoom.id, user.id, now)]);
    this.peopleRooms = null;
    for (const agentId of call.agentIds) {
      await this.store.pick(agentsRoom.id, agentId, user.id, now);
      await this.confine(agentId);
    }
    return { ok: true, pair: { id: agentsRoom.id, name: peopleRoom.name, peopleRoomId: peopleRoom.id, agentsRoomId: agentsRoom.id } };
  }

  /** As `roomsCompatible`, for a pair not made yet whose people are `people`. */
  private async roomsCompatibleWith(rooms: ReadonlySet<string>, people: readonly UserId[]): Promise<boolean> {
    const partners = (ids: readonly UserId[]) => JSON.stringify(ids.filter((id) => this.host.wall.isPartner(id)).toSorted());
    for (const room of rooms) if (partners(await this.store.peopleIn(room, false)) !== partners(people)) return false;
    const everyone = new Set<UserId>(people);
    for (const room of rooms) for (const id of await this.store.peopleIn(room, false)) everyone.add(id);
    return !(await this.host.wall.refusesMembers(true, null, [...everyone]));
  }

  private async pick(user: User, administrator: boolean, call: Extract<PairCall, { op: "pair-pick" }>): Promise<PairAnswer> {
    const pair = await this.store.pairById(call.pairId);
    const owner = await this.store.ownerOf(call.agentId);
    if (!pair || owner === null) return refused("not found");
    if (!administrator && owner !== user.id) return refused("forbidden");
    if (!(await this.store.isMember(pair.peopleRoomId, owner))) return refused("agent refused");
    if (call.picked) {
      if (!(await this.compatible(call.agentId, pair.peopleRoomId))) return refused("agent refused");
      await this.store.pick(pair.pairId, call.agentId, user.id, new Date().toISOString());
    } else {
      await this.store.unpick(pair.pairId, call.agentId);
    }
    await this.syncNow(pair.peopleRoomId);
    return { ok: true, picked: call.picked };
  }

  /** Who wrote each message, as the agent `agentId` needs to know it: whether it is its owner, and whether a partner. */
  senders(agentId: UserId, ids: readonly UserId[]) {
    return this.store.senderInfo(agentId, ids);
  }

  /** Answers `call` from the agent `agentId`, whose app the Worker has checked. */
  async agentCall(agentId: UserId, call: AgentCall): Promise<AgentAnswer> {
    const follow = await this.store.followOf(agentId, call.threadId, call.roomId);
    if (!follow) return { ok: false, error: "That isn't a thread your owner tagged you in. Its id is the `thread` an event told you of." };
    if (call.op === "stop") return { ok: true, stopped: await this.store.stop(follow.room_id, follow.thread_id, agentId, new Date().toISOString(), { agentId }) };
    const where = await this.store.byRoom(follow.room_id);
    if (where?.tab !== "people") return { ok: false, error: "That thread isn't in a People tab." };
    return { ok: true, peopleRoomId: where.peopleRoomId, agentsRoomId: where.agentsRoomId, threadId: follow.thread_id };
  }
}
