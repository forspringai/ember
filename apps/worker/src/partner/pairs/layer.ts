import type { MembersChange, SharedRoom, User, UserId } from "@ember/protocol";
import type { PairAgent, PairView, ThreadFollow } from "@ember/protocol/partner";
import type { Db } from "../../db";
import { sortableId } from "../../ids";
import type { RoomEvent } from "../../room-log";
import type { Wall } from "../wall";
import { stopsFollowing } from "./policy";
import { PairStore } from "./store";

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

  /** Whether `agentId` could be in the pairs it is picked for, with `extra` too: no two partners who share no room are in them together. */
  private async compatible(agentId: UserId, extra: string | null): Promise<boolean> {
    const pairs = await this.store.pairsPickedFor(agentId);
    const rooms = new Set(pairs.map((pair) => pair.peopleRoomId));
    if (extra !== null) rooms.add(extra);
    const everyone = new Set<UserId>();
    for (const room of rooms) for (const id of await this.store.peopleIn(room)) everyone.add(id);
    return !(await this.host.wall.refusesMembers(true, null, [...everyone]));
  }

  /** The agents picked for the pair that may be in it now: owned by someone in its People room, and compatible with the rest of their pairs. */
  private async wantedAgents(pairId: string, people: readonly UserId[]): Promise<UserId[]> {
    const agents: UserId[] = [];
    for (const agentId of await this.store.pickedAgents(pairId, people)) if (await this.compatible(agentId, null)) agents.push(agentId);
    return agents;
  }

  /**
   * Keeps `agentId`, which is in a pair, to the rooms of the pairs it is picked for: it is given no open
   * room from now on (`rooms_picked`, as a partner is), and leaves the rooms it was in beside them.
   */
  private async confine(agentId: UserId): Promise<void> {
    await this.store.keepToPickedRooms(agentId);
    const keep = (await this.store.pairsPickedFor(agentId)).flatMap((pair) => [pair.peopleRoomId, pair.agentsRoomId]);
    for (const roomId of await this.store.roomsOutside(agentId, keep)) {
      const room = await this.store.roomOf(roomId);
      if (room) await this.host.changeMembers(room, { addedIds: [], removedIds: [agentId] });
    }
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

  private async syncNow(roomId: string): Promise<void> {
    const where = await this.store.byRoom(roomId);
    if (!where) return;
    const people = await this.store.peopleIn(where.peopleRoomId);
    const agents = await this.wantedAgents(where.pairId, people);
    const wanted = new Set([...people, ...agents]);
    for (const room of [where.peopleRoomId, where.agentsRoomId]) {
      const shared = await this.store.roomOf(room);
      if (shared?.kind !== "closed") continue;
      const have = new Set(await this.store.membersOf(room));
      const addedIds = [...wanted].filter((id) => !have.has(id));
      const removedIds = [...have].filter((id) => !wanted.has(id));
      if (addedIds.length === 0 && removedIds.length === 0) continue;
      await this.host.changeMembers(shared, { addedIds, removedIds });
      // People hear only mentions of the Agents tab: agent chatter buzzes no phone.
      if (room === where.agentsRoomId && addedIds.length > 0) {
        await this.host.db.run(`UPDATE memberships SET involvement = 'mentions' WHERE room_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND involvement = 'everything'`, room, JSON.stringify(addedIds));
      }
    }
    // What an agent that left followed, or whose owner left, is forgotten.
    await this.store.dropStrayFollows(where.peopleRoomId);
    for (const agentId of agents) await this.confine(agentId);
  }

  /** Sets every pair's rooms right, at most every ten minutes unless `force`: for the Workspace's start and alarm. Idempotent. */
  async repair(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.repairedAt < REPAIR_EVERY_MS) return;
    this.repairedAt = now;
    for (const pair of await this.store.all()) await this.syncNow(pair.peopleRoomId).catch((error) => console.error("Could not repair a pair's rooms", error instanceof Error ? error.name : ""));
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
        if (call.op === "follow-mode") return { ok: true, updated: await this.store.setEveryone(call.roomId, call.threadId, call.everyone, administrator ? null : user.id) };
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
      if (!(await this.compatibleWith(agentId, people))) return refused("agent refused");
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

  /** Whether `agentId` could be picked for a pair whose people are `people`, as `compatible` asks for one that exists. */
  private async compatibleWith(agentId: UserId, people: readonly UserId[]): Promise<boolean> {
    const everyone = new Set<UserId>(people);
    for (const pair of await this.store.pairsPickedFor(agentId)) for (const id of await this.store.peopleIn(pair.peopleRoomId)) everyone.add(id);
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
