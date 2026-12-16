import type { MembersChange, SharedRoom, User, UserId } from "@ember/protocol";
import type { PairView, ThreadFollow } from "@ember/protocol/partner";
import type { Db } from "../../db";
import { sortableId } from "../../ids";
import type { Wall } from "../wall";
import { PairStore } from "./store";

// Paired rooms (docs/forspring-layer.md): a joint People room and a companion Agents room, linked 1:1,
// whose membership follows the People room's, and the threads agents follow. The Workspace owns one of
// these and calls it at a few places (the hook table); everything else is here.

/** What the Workspace lends this layer: its storage, the wall, and the few room changes only it can make. */
export interface PairsHost {
  db: Db;
  wall: Wall;
  isAdministrator(userId: UserId): Promise<boolean>;
  /**
   * Puts `change.addedIds` in, and takes `change.removedIds` out of, the closed room `room`, as the room's
   * settings would, telling those it concerns. The caller already holds the Workspace's one-at-a-time lock.
   */
  changeMembers(room: SharedRoom, change: MembersChange): Promise<void>;
  /** Makes a closed room with `memberIds` in it, and tells them. */
  makeRoom(room: SharedRoom, creatorId: UserId, memberIds: UserId[]): Promise<void>;
}

/** What administrators and people ask of the pairs. */
export type PairCall =
  | { op: "pairs" }
  | { op: "pair-create"; name: string; memberIds: UserId[] }
  | { op: "pair-unlink"; pairId: string }
  | { op: "follows"; roomId: string; threadId: string }
  | { op: "stop-following"; roomId: string; threadId: string };

export type PairAnswer =
  | { ok: true; pairs: PairView[] }
  | { ok: true; pair: PairView }
  | { ok: true; unlinked: true }
  | { ok: true; follows: ThreadFollow[] }
  | { ok: true; stopped: number }
  | { ok: false; error: "forbidden" | "not found" | "not a person" | "pair refused" };

/** What an agent's app asks, as the agent, through the MCP tools. */
export type AgentCall = { op: "stop"; threadId: string; roomId?: string } | { op: "result"; threadId: string; roomId?: string };

export type AgentAnswer = { ok: true; stopped: number } | { ok: true; peopleRoomId: string; agentsRoomId: string; threadId: string } | { ok: false; error: string };

export const PAIR_OPS = ["pairs", "pair-create", "pair-unlink", "follows", "stop-following"] as const;
export const isPairCall = (call: { op: string }): call is PairCall => (PAIR_OPS as readonly string[]).includes(call.op);

const refused = (error: Extract<PairAnswer, { ok: false }>["error"]): PairAnswer => ({ ok: false, error });
const AGENTS_SUFFIX = " · agents";

export class PairsLayer {
  private readonly store: PairStore;

  constructor(private readonly host: PairsHost) {
    this.store = new PairStore(host.db);
  }

  /**
   * Brings the membership of the pair `roomId` belongs to in line with its People room: the people there
   * and their agents are in both rooms, and no one else, so that when someone joins or leaves the People
   * room their agents, and they, do in the Agents room. Does nothing for a room that is in no pair.
   */
  async sync(roomId: string): Promise<void> {
    const where = await this.store.byRoom(roomId);
    if (!where) return;
    const people = await this.store.peopleIn(where.peopleRoomId);
    const wanted = new Set([...people, ...(await this.store.agentsOf(people))]);
    for (const roomId of [where.peopleRoomId, where.agentsRoomId]) {
      const room = await this.store.roomOf(roomId);
      if (room?.kind !== "closed") continue;
      const have = new Set(await this.store.membersOf(roomId));
      const addedIds = [...wanted].filter((id) => !have.has(id));
      const removedIds = [...have].filter((id) => !wanted.has(id));
      if (addedIds.length === 0 && removedIds.length === 0) continue;
      await this.host.changeMembers(room, { addedIds, removedIds });
      // Everyone hears only mentions of the Agents tab: agent chatter buzzes no phone.
      if (roomId === where.agentsRoomId && addedIds.length > 0) {
        await this.host.db.run(`UPDATE memberships SET involvement = 'mentions' WHERE room_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND involvement = 'everything'`, roomId, JSON.stringify(addedIds));
      }
    }
  }

  /** An agent was made for `ownerId`: it joins the pairs its owner is in. */
  async agentMade(ownerId: UserId): Promise<void> {
    for (const pair of await this.store.pairsOf(ownerId, false)) await this.sync(pair.peopleRoomId);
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
    const where = await this.store.byRoom(roomId);
    if (where?.tab !== "people") return people;
    const owners = await this.store.ownersOf(people.map(({ id }) => id));
    return people.filter(({ id }) => !owners.has(id) || owners.get(id) === viewerId);
  }

  /** Answers `call` from `user`, whom the Workspace has signed in. */
  async answer(user: User, call: PairCall): Promise<PairAnswer> {
    const administrator = await this.host.isAdministrator(user.id);
    switch (call.op) {
      case "pairs":
        return { ok: true, pairs: await this.store.pairsOf(user.id, administrator) };
      case "pair-create": {
        if (!administrator) return refused("forbidden");
        const memberIds = [...new Set([user.id, ...call.memberIds])];
        const people = await this.store.activePeople(memberIds);
        if (people.length !== memberIds.length) return refused("not a person");
        if (await this.host.wall.refusesMembers(true, null, people)) return refused("pair refused");
        const everyone = [...people, ...(await this.store.agentsOf(people))];
        const peopleRoom: SharedRoom = { id: sortableId(), kind: "closed", name: call.name, icon: null };
        const agentsRoom: SharedRoom = { id: sortableId(), kind: "closed", name: `${call.name}${AGENTS_SUFFIX}`, icon: null };
        await this.host.makeRoom(peopleRoom, user.id, everyone);
        await this.host.makeRoom(agentsRoom, user.id, everyone);
        await this.host.db.batch([this.store.link(peopleRoom.id, agentsRoom.id, user.id, new Date().toISOString())]);
        return { ok: true, pair: { id: agentsRoom.id, name: peopleRoom.name, peopleRoomId: peopleRoom.id, agentsRoomId: agentsRoom.id } };
      }
      case "pair-unlink": {
        if (!administrator) return refused("forbidden");
        if (!(await this.store.pairById(call.pairId))) return refused("not found");
        await this.store.unlink(call.pairId);
        return { ok: true, unlinked: true };
      }
      case "follows":
      case "stop-following": {
        // A thread's followers are told to those in its room, and no one else.
        if (!(await this.store.isMember(call.roomId, user.id)) || !(await this.store.byRoom(call.roomId))) return refused("not found");
        const now = new Date().toISOString();
        if (call.op === "follows") return { ok: true, follows: await this.store.followsIn(call.roomId, call.threadId, now) };
        return { ok: true, stopped: await this.store.stop(call.roomId, call.threadId, user.id, now, administrator ? {} : { ownerId: user.id }) };
      }
    }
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
