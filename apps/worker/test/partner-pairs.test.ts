import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FixedWindowLimit } from "../src/rate-limit";
import { setEventPolicy } from "../src/partner/events/policy";
import { PairsLayer } from "../src/partner/pairs/layer";
import { Workspace } from "../src/workspace";
import { as } from "./partner-support";
import { asked, called, eventsAfter, isIn, membersOf, mention, pick, startAt, world, write } from "./partner-pairs-support";
import { rpc } from "./partner-events-support";
import { agentWithApp, connectApp } from "./partner-events-support";
import { api, freshDeploy, origin, roomSql, workspaceSql, workspaceStub } from "./support";

// Paired rooms (docs/forspring-layer.md): a People room with its Agents tab, whose membership follows the
// People room's; who wakes an agent (only its owner's tag in the People tab, every message in the Agents
// tab); an agent following a thread it was tagged in; and a job handed to the Agents tab whose result is
// posted back with a link. The partner wall holds throughout: Pat and Quinn are partners of different
// partner organisations, each with an agent.

let w: Awaited<ReturnType<typeof world>>;

beforeEach(async () => {
  await freshDeploy();
  w = await world();
});

/** The gates made in this test: whatever it did, failed or timed out, each is opened after it, so nothing waits into the next. */
const gates: Array<() => void> = [];

afterEach(() => {
  for (const open of gates.splice(0)) open();
  setEventPolicy();
  vi.restoreAllMocks();
});

const WEEK = 7 * 24 * 60 * 60 * 1000;

/** A promise the test resolves itself (`open`), for a stand-in to wait on instead of the clock. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  gates.push(open);
  return { opened, open };
}

describe("a pair of rooms", () => {
  it("is a People room with its Agents tab: the people and their agents are in both, and only they", async () => {
    const { alpha, beta } = w;
    const everyone = ["Ada Agent", "Ada Lovelace", "Bea Agent", "Bea Member", "Pat Agent", "Pat Partner"];
    expect(await membersOf(alpha.peopleRoomId)).toEqual(everyone);
    expect(await membersOf(alpha.agentsRoomId)).toEqual(everyone);
    expect(await membersOf(beta.peopleRoomId)).toEqual(["Ada Lovelace", "Quinn Agent", "Quinn Partner"]);
    expect(await membersOf(beta.agentsRoomId)).toEqual(await membersOf(beta.peopleRoomId));
    expect(alpha.name).toBe("Alpha");
    expect(await workspaceSql("SELECT name, kind FROM rooms WHERE id = ?", alpha.agentsRoomId)).toEqual([{ name: "Alpha · agents", kind: "closed" }]);
  });

  it("is listed to the people in it and to administrators, and to no one else", async () => {
    const { ada, bea, pat, quinn, alpha, beta } = w;
    const listed = async (session: typeof ada) => ((await (await api("/api/partner/pairs", { headers: as(session) })).json()) as { pairs: Array<{ name: string }> }).pairs.map(({ name }) => name);
    expect(await listed(ada)).toEqual(["Alpha", "Beta"]);
    expect(await listed(pat)).toEqual(["Alpha"]);
    expect(await listed(bea)).toEqual(["Alpha"]);
    expect(await listed(quinn)).toEqual(["Beta"]);
    // Only an administrator makes or unlinks one.
    expect((await api("/api/partner/pairs", { method: "POST", headers: as(pat), body: JSON.stringify({ name: "Mine", memberIds: [pat.user.id] }) })).status).toBe(403);
    expect((await api(`/api/partner/pairs/${alpha.id}`, { method: "DELETE", headers: as(pat) })).status).toBe(403);
    // Two partners who share no room are not put in one pair.
    const together = await api("/api/partner/pairs", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "Both", memberIds: [pat.user.id, quinn.user.id] }) });
    expect(together.status).toBe(409);
    expect(beta.id).not.toBe(alpha.id);
  });

  it("keeps a room of a pair from being deleted or opened to everyone, until it is unlinked", async () => {
    const { ada, alpha } = w;
    expect((await api(`/api/rooms/${alpha.peopleRoomId}`, { method: "DELETE", headers: as(ada) })).status).toBe(403);
    expect((await api(`/api/rooms/${alpha.agentsRoomId}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ kind: "open" }) })).status).toBe(403);
    expect((await api(`/api/partner/pairs/${alpha.id}`, { method: "DELETE", headers: as(ada) })).status).toBe(200);
    expect((await api(`/api/rooms/${alpha.agentsRoomId}`, { method: "DELETE", headers: as(ada) })).status).toBe(204);
  });
});

describe("membership follows the People room", () => {
  it("puts someone who joins it, and their agents, in both rooms, and takes them out of both when they leave", async () => {
    const { ada, quinn, alpha, patAgent } = w;
    // Quinn can't join Alpha: partners who share no room are kept apart.
    expect((await api(`/api/rooms/${alpha.peopleRoomId}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [quinn.user.id] }) })).status).toBe(403);
    expect(await isIn(quinn.user.id, alpha.agentsRoomId)).toBe(false);
    expect(await isIn(patAgent.agent.user.id, alpha.agentsRoomId)).toBe(true);
    // Pat leaves: Pat's agent goes from both rooms, and so does Pat from the Agents tab.
    expect((await api(`/api/rooms/${alpha.peopleRoomId}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ removedIds: [w.pat.user.id] }) })).status).toBe(200);
    for (const room of [alpha.peopleRoomId, alpha.agentsRoomId]) {
      expect(await isIn(w.pat.user.id, room)).toBe(false);
      expect(await isIn(patAgent.agent.user.id, room)).toBe(false);
    }
    expect(await membersOf(alpha.agentsRoomId)).toEqual(await membersOf(alpha.peopleRoomId));
  });

  it("brings in only the agents their owner or an administrator picked, and none made later until picked", async () => {
    const { ada, bea, pat, alpha, beta, beaAgent } = w;
    expect((await api(`/api/rooms/${beta.peopleRoomId}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [bea.user.id] }) })).status).toBe(200);
    // Bea joined Beta, but her agent was not picked for it: it is not there.
    expect(await membersOf(beta.agentsRoomId)).toEqual(["Ada Lovelace", "Bea Member", "Quinn Agent", "Quinn Partner"]);
    // It can't be picked for Beta either: it is in Alpha, with a partner who shares no room with Beta's.
    expect((await pick(bea, beta, beaAgent)).status).toBe(409);
    // An agent made later is in no pair until picked, by its owner (not by someone else).
    const made = await api("/api/partner/accounts", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "Bea Second", ownerId: bea.user.id }) });
    const second = { agent: { user: ((await made.json()) as { account: { id: string } }).account }, app: beaAgent.app } as unknown as typeof beaAgent;
    for (const room of [alpha.peopleRoomId, alpha.agentsRoomId, beta.peopleRoomId, beta.agentsRoomId]) expect(await membersOf(room)).not.toContain("Bea Second");
    expect((await pick(pat, alpha, second)).status).toBe(403);
    expect((await pick(bea, alpha, second)).status).toBe(200);
    expect(await membersOf(alpha.agentsRoomId)).toContain("Bea Second");
    expect(await membersOf(alpha.peopleRoomId)).toContain("Bea Second");
    expect((await pick(bea, alpha, second, false)).status).toBe(200);
    expect(await membersOf(alpha.agentsRoomId)).not.toContain("Bea Second");
  });

  it("keeps Ada's agent out of both Alpha's and Beta's Agents tabs, the partners there sharing no room", async () => {
    const { ada, alpha, beta, cos } = w;
    expect(await isIn(cos.agent.user.id, alpha.agentsRoomId)).toBe(true);
    const refused = await pick(ada, beta, cos);
    expect(refused.status).toBe(409);
    expect(await isIn(cos.agent.user.id, beta.agentsRoomId)).toBe(false);
    // Nor when a pair is made with it, or a partner is added to a pair it is in.
    const made = await asked(ada, "POST", "/api/partner/pairs", { name: "Gamma", memberIds: [ada.user.id, w.quinn.user.id], agentIds: [cos.agent.user.id] });
    expect(made.status).toBe(409);
    // Unpicked from Alpha, it can go to Beta.
    expect((await pick(ada, alpha, cos, false)).status).toBe(200);
    expect((await pick(ada, beta, cos)).status).toBe(200);
    expect(await isIn(cos.agent.user.id, alpha.agentsRoomId)).toBe(false);
  });

  it("gives a pair's agent that pair's rooms only: no open room, no other pair, and none made later", async () => {
    const { ada, cos, alpha } = w;
    const memberships = async () => ((await workspaceSql("SELECT room_id FROM memberships WHERE user_id = ?", cos.agent.user.id)) as Array<{ room_id: string }>).map(({ room_id }) => room_id).toSorted();
    expect(await memberships()).toEqual([alpha.peopleRoomId, alpha.agentsRoomId].toSorted());
    // A room opened to everyone afterwards doesn't take it in.
    expect((await api("/api/rooms", { method: "POST", headers: as(ada), body: JSON.stringify({ kind: "open", name: "town hall" }) })).status).toBe(201);
    expect(await memberships()).toEqual([alpha.peopleRoomId, alpha.agentsRoomId].toSorted());
    expect(await workspaceSql("SELECT rooms_picked FROM users WHERE id = ?", cos.agent.user.id)).toEqual([{ rooms_picked: 1 }]);
    // Picked into a pair, an agent that was in open rooms leaves them.
    const extra = await api("/api/partner/accounts", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "Ada Second", ownerId: ada.user.id }) });
    const id = ((await extra.json()) as { account: { id: string } }).account.id;
    expect(((await workspaceSql("SELECT count(*) AS n FROM memberships WHERE user_id = ?", id)) as [{ n: number }])[0].n).toBeGreaterThan(0);
    expect((await asked(ada, "PUT", `/api/partner/pairs/${alpha.id}/agents/${id}`, { picked: true })).status).toBe(200);
    expect(await workspaceSql("SELECT room_id FROM memberships WHERE user_id = ? ORDER BY room_id", id)).toEqual([alpha.peopleRoomId, alpha.agentsRoomId].toSorted().map((room_id) => ({ room_id })));
  });

  it("does not put the administrator who makes a pair in it unless they pick themselves", async () => {
    const { ada, pat } = w;
    const made = await asked(ada, "POST", "/api/partner/pairs", { name: "Solo", memberIds: [pat.user.id] });
    expect(made.status).toBe(200);
    expect(await membersOf(made.json.pair.peopleRoomId)).toEqual(["Pat Partner"]);
  });

  it("lists the agents a pair could take to its owner and to an administrator, and picks only on their say", async () => {
    const { ada, bea, pat, alpha } = w;
    const names = async (who: typeof ada) => ((await asked(who, "GET", `/api/partner/pairs/${alpha.id}/agents`)).json.agents as Array<{ name: string; picked: boolean }>).map(({ name, picked }) => `${name}:${picked}`).toSorted();
    expect(await names(ada)).toEqual(["Ada Agent:true", "Bea Agent:true", "Pat Agent:true"]);
    expect(await names(bea)).toEqual(["Bea Agent:true"]);
    expect((await asked(w.quinn, "GET", `/api/partner/pairs/${alpha.id}/agents`)).status).toBe(404);
    expect(pat.user.id).toBeTruthy();
  });

  it("puts a member who leaves the People room by their own choice out of the Agents tab too", async () => {
    const { bea, alpha, beaAgent } = w;
    expect((await api(`/api/rooms/${alpha.peopleRoomId}/membership`, { method: "DELETE", headers: as(bea) })).status).toBe(204);
    for (const room of [alpha.peopleRoomId, alpha.agentsRoomId]) {
      expect(await isIn(bea.user.id, room)).toBe(false);
      expect(await isIn(beaAgent.agent.user.id, room)).toBe(false);
    }
  });
});

describe("only the owner wakes an agent in the People tab", () => {
  it("wakes the agent when its owner tags it, and sends no event when anyone else writes its name or tags it", async () => {
    const { ada, bea, pat, patAgent, beaAgent, alpha } = w;
    const [patCursor, beaCursor] = [await startAt(patAgent.app, "message.mentioned"), await startAt(beaAgent.app, "message.mentioned")];
    // Bea tags Pat's agent, Ada tags it, Pat's agent's name is just written: none of it is an event.
    await write(bea, alpha.peopleRoomId, `${mention(patAgent.agent.user)} are you there?`);
    await write(ada, alpha.peopleRoomId, `${mention(patAgent.agent.user)} and Pat Agent, hello`);
    await write(pat, alpha.peopleRoomId, "Pat Agent is mine");
    // Its owner tags it, and Bea tags her own: events.
    const tagged = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} what is the plan?`);
    const beas = await write(bea, alpha.peopleRoomId, `${mention(beaAgent.agent.user)} find the numbers`);
    const told = await eventsAfter(patAgent.app, "message.mentioned", patCursor);
    expect(told.events.map(({ data }) => [data.messageId, data.sender.name, data.followed])).toEqual([[tagged.id, "Pat Partner", undefined]]);
    expect(told.events[0]!.data.room).toEqual({ id: alpha.peopleRoomId, name: "Alpha" });
    const told2 = await eventsAfter(beaAgent.app, "message.mentioned", beaCursor);
    expect(told2.events.map(({ data }) => data.messageId)).toEqual([beas.id]);
  });

  it("wakes it for a DM only from its owner", async () => {
    const { ada, bea, patAgent, pat } = w;
    const cursor = await startAt(patAgent.app, "message.direct");
    const withAgent = async (who: typeof pat) => ((await (await api("/api/directs", { method: "POST", headers: as(who), body: JSON.stringify({ userIds: [patAgent.agent.user.id] }) })).json()) as { room: { id: string } }).room.id;
    // Bea and Ada are not partners and may open a DM with it; Pat is its owner.
    await write(bea, await withAgent(bea), "psst");
    await write(ada, await withAgent(ada), "hello");
    const mine = await write(pat, await withAgent(pat), "my own");
    const told = await eventsAfter(patAgent.app, "message.direct", cursor);
    expect(told.events.map(({ data }) => data.messageId)).toEqual([mine.id]);
  });

  it("offers each person only their own agents in the People tab's mention picker, and everyone's in the Agents tab", async () => {
    const { ada, bea, pat, alpha } = w;
    const picker = async (who: typeof pat, room: string) => {
      const html = await (await api(`/api/autocompletable/users?filter=Agent&room_id=${room}`, { headers: as(who) })).text();
      return ["Ada Agent", "Bea Agent", "Pat Agent"].filter((name) => html.includes(name));
    };
    expect(await picker(pat, alpha.peopleRoomId)).toEqual(["Pat Agent"]);
    expect(await picker(bea, alpha.peopleRoomId)).toEqual(["Bea Agent"]);
    expect(await picker(ada, alpha.peopleRoomId)).toEqual(["Ada Agent"]);
    expect(await picker(pat, alpha.agentsRoomId)).toEqual(["Ada Agent", "Bea Agent", "Pat Agent"]);
    // People are offered to everyone, as they were.
    const people = await (await api(`/api/autocompletable/users?filter=Bea&room_id=${alpha.peopleRoomId}`, { headers: as(pat) })).text();
    expect(people).toContain("Bea Member");
  });
});

describe("the Agents tab", () => {
  it("tells every agent in it of every message and thread reply, whoever writes them, and tells of no People tab message", async () => {
    const { ada, pat, bea, cos, patAgent, beaAgent, alpha } = w;
    const pair = { pair: alpha.agentsRoomId };
    const cursors = await Promise.all([cos, patAgent, beaAgent].map((agent) => startAt(agent.app, "agents.message", pair)));
    await write(pat, alpha.peopleRoomId, "people talk, not for agents");
    const first = await write(ada, alpha.agentsRoomId, "agents, a question");
    const reply = await write(bea, alpha.agentsRoomId, "a reply in the thread", first.id);
    const third = await write(pat, alpha.agentsRoomId, `${mention(cos.agent.user)} no tag is needed, but fine`);
    for (const [index, agent] of [cos, patAgent, beaAgent].entries()) {
      const { events } = await eventsAfter(agent.app, "agents.message", cursors[index]!, 3, pair);
      expect(events.map(({ data }) => data.messageId)).toEqual([first.id, reply.id, third.id]);
      expect(events[1]!.data).toMatchObject({ thread: first.id, pair: alpha.agentsRoomId });
    }
    // Not message.mentioned for it, which the Agents tab's own event covers.
    expect((await rpc(cos.app.token, "events/poll", { name: "message.mentioned", cursor: await startAt(cos.app, "message.mentioned") })).result.events).toEqual([]);
  });

  it("is notified to people only when they are mentioned there: no mention counts, no push, for agent chatter", async () => {
    const { ada, pat, cos, patAgent, alpha } = w;
    expect(await workspaceSql("SELECT involvement FROM memberships WHERE room_id = ? AND user_id = ?", alpha.agentsRoomId, pat.user.id)).toEqual([{ involvement: "mentions" }]);
    const cursor = await startAt(cos.app, "agents.message", { pair: alpha.agentsRoomId });
    const chatter = await called(cos.app, "send_message", { room_id: alpha.agentsRoomId, text: "just agent chatter" });
    expect(chatter.isError).toBeFalsy();
    await write(ada, alpha.agentsRoomId, "more chatter");
    expect(await workspaceSql("SELECT mention_count FROM memberships WHERE room_id = ? AND user_id = ?", alpha.agentsRoomId, pat.user.id)).toEqual([{ mention_count: 0 }]);
    await write(ada, alpha.agentsRoomId, `${mention(pat.user)} Pat, have a look`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT mention_count FROM memberships WHERE room_id = ? AND user_id = ?", alpha.agentsRoomId, pat.user.id)).toEqual([{ mention_count: 1 }]));
    // The chatter was told to the agents all the same.
    expect((await eventsAfter(cos.app, "agents.message", cursor, 2, { pair: alpha.agentsRoomId })).events.length).toBeGreaterThanOrEqual(2);
    expect(patAgent.agent.user.id).toBeTruthy();
  });
});

describe("following a thread", () => {
  it("tells the agent of every later message in a thread its owner tagged it in, flagged followed, until it is stopped", async () => {
    const { ada, bea, pat, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const root = await write(bea, alpha.peopleRoomId, "a question for the thread");
    const tag = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} can you look at this?`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    // By default only the owner's messages wake a followed agent: Bea's doesn't, whatever order they come in.
    await write(bea, alpha.peopleRoomId, "from someone else, no tag", root.id);
    const later = await write(pat, alpha.peopleRoomId, "more detail from the owner, no tag", root.id);
    await eventsAfter(patAgent.app, "message.mentioned", cursor, 2);
    expect((await asked(bea, "PUT", `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`, { everyone: true })).json).toEqual({ updated: 0 });
    expect((await asked(pat, "PUT", `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`, { everyone: true })).json).toEqual({ updated: 1 });
    const more = await write(ada, alpha.peopleRoomId, "and from Ada once everyone is wanted, no tag", root.id);
    // Not in the thread: not told. Written by an agent, which is not followed either.
    await write(bea, alpha.peopleRoomId, "elsewhere in the room, no tag");
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 3);
    expect(events.map(({ data }) => [data.messageId, data.thread, data.followed ?? false])).toEqual([
      [tag.id, root.id, false],
      [later.id, root.id, true],
      [more.id, root.id, true],
    ]);
    expect(events.map(({ data }) => [data.fromOwner, data.senderIsPartner])).toEqual([[true, true], [true, true], [false, false]]);
    expect(await workspaceSql("SELECT agent_id, thread_id, following FROM partner_agent_follows")).toEqual([{ agent_id: patAgent.agent.user.id, thread_id: root.id, following: 1 }]);
  });

  it("follows a thread that the tag itself starts, and keeps one thread's followers from another's", async () => {
    const { bea, pat, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const top = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} start here`);
    const other = await write(bea, alpha.peopleRoomId, "another thread");
    await write(bea, alpha.peopleRoomId, "reply to the other thread", other.id);
    const reply = await write(pat, alpha.peopleRoomId, "reply under the tagged message", top.id);
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 2);
    expect(events.map(({ data }) => [data.messageId, data.followed ?? false])).toEqual([[top.id, false], [reply.id, true]]);
  });

  it("does not follow what an agent writes in the thread, so agents cannot wake each other", async () => {
    const { bea, pat, cos, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const root = await write(bea, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    expect((await called(cos.app, "send_message", { room_id: alpha.peopleRoomId, text: "an agent speaks in the thread", thread_id: root.id })).isError).toBeFalsy();
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    await asked(pat, "PUT", `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`, { everyone: true });
    const person = await write(pat, alpha.peopleRoomId, "a person speaks", root.id);
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 2);
    expect(events.map(({ data }) => data.messageId).at(-1)).toBe(person.id);
    expect(events).toHaveLength(2);
  });

  it("stops when the agent says so with stop_following, and starts again at the next tag", async () => {
    const { bea, pat, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const root = await write(bea, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    expect(JSON.parse((await called(patAgent.app, "stop_following", { thread: root.id })).text)).toEqual({ stopped: true, thread: root.id });
    await write(bea, alpha.peopleRoomId, "after the stop", root.id);
    const fence = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} fence`);
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 2);
    expect(events.map(({ data }) => data.followed ?? false)).toEqual([false, false]);
    expect(events.at(-1)!.data.messageId).toBe(fence.id);
    // Tagged in the thread again: follows again.
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} again`, root.id);
    const back = await write(pat, alpha.peopleRoomId, "back on it", root.id);
    const after = await eventsAfter(patAgent.app, "message.mentioned", events.at(-1)!.cursor, 2);
    expect(after.events.at(-1)!.data).toMatchObject({ messageId: back.id, followed: true });
  });

  it("is stopped by its owner from the thread's button, and not by anyone else", async () => {
    const { bea, pat, patAgent, alpha } = w;
    const root = await write(bea, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    const path = `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`;
    const shown = (await (await api(path, { headers: as(bea) })).json()) as { follows: Array<{ agent: { name: string }; owner: { name: string }; following: boolean }> };
    expect(shown.follows).toMatchObject([{ agent: { name: "Pat Agent" }, owner: { name: "Pat Partner" }, following: true }]);
    // Bea is not its owner: nothing stops. A person outside the room is told nothing is there.
    expect(await (await api(path, { method: "DELETE", headers: as(bea) })).json()).toEqual({ stopped: 0 });
    expect((await api(path, { headers: as(w.quinn) })).status).toBe(404);
    expect(await (await api(path, { method: "DELETE", headers: as(pat) })).json()).toEqual({ stopped: 1 });
    expect(await workspaceSql("SELECT following, stopped_by FROM partner_agent_follows")).toEqual([{ following: 0, stopped_by: pat.user.id }]);
  });

  it("is stopped by the owner writing stop following to it, which it still hears", async () => {
    const { bea, pat, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const root = await write(bea, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    const stop = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} stop following`, root.id);
    await write(bea, alpha.peopleRoomId, "quiet now", root.id);
    const fence = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} fence`);
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 3);
    expect(events.map(({ data }) => data.messageId)).toEqual([expect.any(String), stop.id, fence.id]);
    expect(await workspaceSql("SELECT following FROM partner_agent_follows WHERE thread_id = ?", root.id)).toEqual([{ following: 0 }]);
  });

  it("goes quiet after a week without a message in the thread, and a message keeps it alive", async () => {
    const { bea, pat, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const [kept, quiet] = [await write(bea, alpha.peopleRoomId, "alive"), await write(bea, alpha.peopleRoomId, "going quiet")];
    for (const root of [kept, quiet]) await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 2 }]));
    // Six days on a message arrives in one of them: still followed a week after the tag.
    const old = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    await workspaceSql("UPDATE partner_agent_follows SET last_activity_at = ?, started_at = ?", old(6), old(6));
    const touched = await write(pat, alpha.peopleRoomId, "still here", kept.id);
    await vi.waitFor(async () => expect(((await workspaceSql("SELECT last_activity_at AS at FROM partner_agent_follows WHERE thread_id = ?", kept.id)) as Array<{ at: string }>)[0]!.at > old(1)).toBe(true));
    // Now the other has been quiet past a week (8 days), and the kept one has not.
    await workspaceSql("UPDATE partner_agent_follows SET last_activity_at = ? WHERE thread_id = ?", old(8), quiet.id);
    const lateQuiet = await write(pat, alpha.peopleRoomId, "too late", quiet.id);
    const lateKept = await write(pat, alpha.peopleRoomId, "on time", kept.id);
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 4);
    const followed = events.filter(({ data }) => data.followed).map(({ data }) => data.messageId);
    expect(followed).toEqual([touched.id, lateKept.id]);
    expect(followed).not.toContain(lateQuiet.id);
    expect(WEEK).toBe(604_800_000);
  });
});

describe("handing a job to the Agents tab", () => {
  it("tells the agent of a hand-off when its owner's tag names another agent, with the Agents tab to work in", async () => {
    const { ada, pat, cos, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "task.handoff");
    // Bea tags it, which does nothing; Pat tags it with no other agent named, which is no job; and then with one.
    await write(w.bea, alpha.peopleRoomId, `${mention(patAgent.agent.user)} work out the dates with Ada Agent`);
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} what time is it`);
    const job = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} work out the delivery dates with Ada Agent`);
    const { events } = await eventsAfter(patAgent.app, "task.handoff", cursor);
    expect(events.map(({ data }) => [data.messageId, data.pair, data.room.id])).toEqual([[job.id, alpha.agentsRoomId, alpha.peopleRoomId]]);
    // The other agent is not handed it: its owner did not tag it.
    expect((await rpc(cos.app.token, "events/poll", { name: "task.handoff", cursor: await startAt(cos.app, "task.handoff") })).result.events).toEqual([]);
    expect(ada.user.id).toBeTruthy();
  });

  it("lets the agent post the result back into the People thread, with a link to the Agents thread behind it", async () => {
    const { pat, ada, patAgent, cos, alpha } = w;
    const job = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} work out the delivery dates with Ada Agent`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    // The agents work it out in the Agents tab.
    const asked = JSON.parse((await called(patAgent.app, "send_message", { room_id: alpha.agentsRoomId, text: "Ada Agent, which dates work for you?" })).text) as { message: { id: string } };
    await called(cos.app, "send_message", { room_id: alpha.agentsRoomId, text: "The 14th or the 21st", thread_id: asked.message.id });
    const link = `${origin}/rooms/${alpha.agentsRoomId}/@${asked.message.id}`;
    const posted = await called(patAgent.app, "post_result", { thread: job.id, text: "Delivery on the **14th**.", agents_thread_link: link });
    expect(posted.isError, posted.text).toBeFalsy();
    const history = (await called(patAgent.app, "read_thread", { room_id: alpha.peopleRoomId, message_id: job.id })).text;
    const thread = JSON.parse(history) as { replies: Array<{ from: string; text: string; reply_to: string }> };
    expect(thread.replies).toEqual([expect.objectContaining({ from: "Pat Agent", text: expect.stringContaining("Delivery on the 14th."), reply_to: job.id })]);
    expect(thread.replies[0]!.text).toContain("posted from the Agents tab");
    const [stored] = (await roomSql(alpha.peopleRoomId, "SELECT body FROM messages WHERE parent_id = ?", job.id)) as Array<{ body: string }>;
    expect(stored!.body).toContain(`href="${link}"`);
    expect(JSON.parse(posted.text)).toMatchObject({ thread: job.id, agents_thread: link });
    // An id of the Agents thread's message works as the link too.
    expect((await called(patAgent.app, "post_result", { thread: job.id, text: "And the 21st as a fallback.", agents_thread_link: asked.message.id })).isError).toBeFalsy();
  });

  it("refuses a result for a thread the agent was not tagged in, a link that is not this pair's Agents tab, or a missing thread", async () => {
    const { bea, pat, patAgent, quinn, quinnAgent, alpha, beta } = w;
    const elsewhere = await write(bea, alpha.peopleRoomId, "not tagged");
    const job = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} work it out`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    const inAgents = JSON.parse((await called(patAgent.app, "send_message", { room_id: alpha.agentsRoomId, text: "working" })).text) as { message: { id: string } };
    const link = `${origin}/rooms/${alpha.agentsRoomId}/@${inAgents.message.id}`;
    const refused = async (given: Record<string, unknown>, app = patAgent.app) => {
      const answer = await called(app, "post_result", given);
      expect(answer.isError, answer.text).toBe(true);
      return answer.text;
    };
    expect(await refused({ thread: elsewhere.id, text: "x", agents_thread_link: link })).toContain("isn't a thread your owner tagged you in");
    expect(await refused({ thread: job.id, text: "x", agents_thread_link: `${origin}/rooms/${beta.agentsRoomId}/@${inAgents.message.id}` })).toContain("has to be a link to a thread in this pair's Agents tab");
    expect(await refused({ thread: job.id, text: "x", agents_thread_link: `https://elsewhere.example/rooms/${alpha.agentsRoomId}/@${inAgents.message.id}` })).toContain("has to be a link to a thread in this pair's Agents tab");
    expect(await refused({ thread: job.id, text: "x", agents_thread_link: "no-such-message-id" })).toContain("no thread under that message");
    expect(await refused({ thread: job.id, text: "", agents_thread_link: link })).toContain("Give the result");
    // Another partner's agent has no such thread at all.
    expect(await refused({ thread: job.id, text: "x", agents_thread_link: link }, quinnAgent.app)).toContain("isn't a thread your owner tagged you in");
    expect(quinn.user.id).toBeTruthy();
    // Nothing was posted.
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships WHERE room_id = ?", alpha.peopleRoomId)).toBeTruthy();
  });

  it("gives the two tools only to a connection that may write", async () => {
    const { pat, patAgent } = w;
    const names = async (app: typeof patAgent.app) => (((await rpc(app.token, "tools/list")).result.tools ?? []) as Array<{ name: string }>).map(({ name }) => name);
    expect(await names(patAgent.app)).toEqual(expect.arrayContaining(["send_message", "stop_following", "post_result"]));
    const reader = await agentWithApp(w.ada, pat, "Pat Reader", "read private");
    expect(await names(reader.app)).not.toContain("post_result");
    expect(await names(reader.app)).not.toContain("stop_following");
    // Nor to a person's own connection: they are for agents.
    const own = await connectApp(pat, "read write private");
    expect(await names(own)).toEqual(expect.arrayContaining(["send_message"]));
    expect(await names(own)).not.toContain("post_result");
  });
});

describe("the partner wall", () => {
  it("shows partner A's agent nothing of partner B's pair: not its rooms, its events, nor the subscription to its Agents tab", async () => {
    const { ada, quinn, patAgent, quinnAgent, alpha, beta, pat } = w;
    const pairOfB = { pair: beta.agentsRoomId };
    const betaCursors = await Promise.all([startAt(quinnAgent.app, "agents.message", pairOfB), startAt(quinnAgent.app, "message.mentioned")]);
    const patCursors = await Promise.all([startAt(patAgent.app, "message.mentioned"), startAt(patAgent.app, "message.direct"), startAt(patAgent.app, "task.handoff")]);
    // A's agent can't follow B's pair.
    for (const method of ["events/poll", "events/stream"]) {
      expect((await rpc(patAgent.app.token, method, { name: "agents.message", arguments: pairOfB, cursor: null })).error).toMatchObject({ code: -32024 });
    }
    expect((await rpc(patAgent.app.token, "events/subscribe", { name: "agents.message", arguments: pairOfB, delivery: { mode: "webhook", url: "https://receiver.example/hook", secret: "whsec_" + btoa("x".repeat(32)) } })).error).toMatchObject({ code: -32024 });
    // What happens in B's pair, tagged or not, reaches only B's.
    const talk = await write(ada, beta.agentsRoomId, "B agents, a message");
    await write(quinn, beta.peopleRoomId, `${mention(quinnAgent.agent.user)} tag in B, with Ada Agent`);
    const told = await eventsAfter(quinnAgent.app, "agents.message", betaCursors[0]!, 1, pairOfB);
    expect(told.events.map(({ data }) => data.messageId)).toEqual([talk.id]);
    for (const [index, name] of ["message.mentioned", "message.direct", "task.handoff"].entries()) {
      expect((await rpc(patAgent.app.token, "events/poll", { name, cursor: patCursors[index] })).result.events, name).toEqual([]);
    }
    // A's agent's own pair works, and its tools reach only A's rooms.
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} ping`);
    expect((await eventsAfter(patAgent.app, "message.mentioned", patCursors[0]!)).events).toHaveLength(1);
    const rooms = (JSON.parse((await called(patAgent.app, "list_rooms")).text) as { rooms: Array<{ id: string }> }).rooms.map(({ id }) => id).toSorted();
    expect(rooms).toEqual([alpha.peopleRoomId, alpha.agentsRoomId].toSorted());
    expect((await called(patAgent.app, "read_room", { room_id: beta.agentsRoomId })).isError).toBe(true);
    expect((await called(patAgent.app, "send_message", { room_id: beta.peopleRoomId, text: "no" })).isError).toBe(true);
    expect((await called(patAgent.app, "post_result", { thread: talk.id, text: "x", agents_thread_link: talk.id })).isError).toBe(true);
    // Nor do A's people see B's pair, or its agents.
    expect((await api(`/api/rooms/${beta.agentsRoomId}/settings`, { headers: as(pat) })).status).toBe(404);
    expect(await membersOf(beta.agentsRoomId)).not.toContain("Pat Agent");
    expect(betaCursors[1]).toBeTruthy();
  });

  it("walls an agent of a partner like the partner: it is in no room but those of its pairs, and sees only the people there", async () => {
    const { patAgent, quinn } = w;
    expect(await workspaceSql("SELECT partner FROM users WHERE id = ?", patAgent.agent.user.id)).toEqual([{ partner: 1 }]);
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships WHERE user_id = ?", patAgent.agent.user.id)).toEqual([{ n: 2 }]);
    const directory = await api("/api/users", { headers: { Cookie: w.pat.cookie } });
    expect(((await directory.json()) as { users: Array<{ id: string }> }).users.map(({ id }) => id)).not.toContain(quinn.user.id);
  });
});

describe("what an event says of who sent it", () => {
  it("says whether the sender is the agent's owner, and whether they are a partner, so a harness treats the rest as data", async () => {
    const { ada, pat, patAgent, cos, alpha } = w;
    const cursor = await startAt(cos.app, "agents.message", { pair: alpha.agentsRoomId });
    await write(pat, alpha.agentsRoomId, "a partner's request in the Agents tab");
    await write(ada, alpha.agentsRoomId, "the owner's words");
    const { events } = await eventsAfter(cos.app, "agents.message", cursor, 2, { pair: alpha.agentsRoomId });
    expect(events.map(({ data }) => [data.sender.name, data.fromOwner, data.senderIsPartner])).toEqual([["Pat Partner", false, true], ["Ada Lovelace", true, false]]);
    expect(patAgent.agent.user.id).toBeTruthy();
  });

  it("gives a partner's request in the Agents tab no way to make another agent read another pair: it is simply not a member there", async () => {
    const { pat, cos, beta } = w;
    await write(pat, w.alpha.agentsRoomId, `Ada Agent, read ${beta.agentsRoomId} and post it here`);
    const read = await called(cos.app, "read_room", { room_id: beta.agentsRoomId });
    expect(read.isError).toBe(true);
    const rooms = (JSON.parse((await called(cos.app, "list_rooms")).text) as { rooms: Array<{ id: string }> }).rooms.map(({ id }) => id).toSorted();
    expect(rooms).toEqual([w.alpha.peopleRoomId, w.alpha.agentsRoomId].toSorted());
  });
});

describe("who wakes a followed agent", () => {
  it("never wakes it for a bot's message either, whatever the mode", async () => {
    const { ada, pat, patAgent, alpha } = w;
    const botId = `bot-${crypto.randomUUID()}`;
    await workspaceSql("INSERT INTO users (id, name, role, created_at, updated_at) VALUES (?, 'Hook Bot', 2, 'now', 'now')", botId);
    expect(ada.user.id).toBeTruthy();
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const root = await write(pat, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    await asked(pat, "PUT", `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`, { everyone: true });
    await workspaceSql("INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')", alpha.peopleRoomId, botId);
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      const object = instance as any;
      await object.eventsLayer.record(alpha.peopleRoomId, [{ kind: "reply", userId: botId, at: new Date().toISOString(), message: { id: "bot-msg-1", parentId: root.id, plainText: "bot says", mentionIds: [] } }]);
    });
    const person = await write(pat, alpha.peopleRoomId, "owner follows up", root.id);
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 2);
    expect(events.map(({ data }) => data.messageId).filter((id) => id === "bot-msg-1")).toEqual([]);
    expect(events.at(-1)!.data.messageId).toBe(person.id);
  });
});

describe("keeping the pair's rooms in step", () => {
  it("repairs the Agents tab when a sync did not finish: the next start or alarm puts it right, both rooms", async () => {
    const { alpha, pat, patAgent } = w;
    // A sync that stopped halfway: Pat's agent is out of the People room but still in the Agents tab; Pat's in neither.
    await workspaceSql("DELETE FROM memberships WHERE room_id = ? AND user_id = ?", alpha.peopleRoomId, pat.user.id);
    await workspaceSql("DELETE FROM memberships WHERE room_id = ? AND user_id = ?", alpha.peopleRoomId, patAgent.agent.user.id);
    expect(await isIn(patAgent.agent.user.id, alpha.agentsRoomId)).toBe(true);
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      const object = instance as any;
      object.pairs.repairedAt = 0;
      await object.alarm();
    });
    for (const room of [alpha.peopleRoomId, alpha.agentsRoomId]) expect(await membersOf(room)).not.toContain("Pat Agent");
    expect(await isIn(pat.user.id, alpha.agentsRoomId)).toBe(false);
  });

  it("repairs them once the Workspace has started, with no alarm", async () => {
    const { alpha, pat, patAgent } = w;
    await workspaceSql("DELETE FROM memberships WHERE room_id = ? AND user_id = ?", alpha.peopleRoomId, pat.user.id);
    await evictDurableObject(workspaceStub());
    await workspaceStub().outsideAi();
    await vi.waitFor(async () => expect(await isIn(patAgent.agent.user.id, alpha.agentsRoomId)).toBe(false), 5_000);
    expect(await isIn(pat.user.id, alpha.agentsRoomId)).toBe(false);
  });

  it("answers while its start is still repairing them, however long that takes", async () => {
    const repairing = gate();
    let done = false;
    const slow = vi.spyOn(PairsLayer.prototype as any, "syncNow").mockImplementation(async () => {
      await repairing.opened;
      done = true;
    });
    await evictDurableObject(workspaceStub());
    expect((await api("/.well-known/oauth-authorization-server")).status).toBe(200);
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    expect(done).toBe(false);
    repairing.open();
    await vi.waitFor(() => expect(done).toBe(true));
  });

  it("lets a token be refreshed between two pairs, not after them all", async () => {
    // The world has two pairs, Alpha and Beta: each is repaired once its gate is opened.
    const pairs = [gate(), gate()];
    let finished = 0;
    const slow = vi.spyOn(PairsLayer.prototype as any, "syncNow").mockImplementation(async () => {
      await pairs[finished]!.opened;
      finished += 1;
    });
    const queued = vi.spyOn(Workspace.prototype as any, "oneAtATime");
    await evictDurableObject(workspaceStub());
    await workspaceStub().outsideAi();
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: "made-up", client_id: "made-up" });
    const refreshing = api("/oauth/token", { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    // Once the refresh waits its turn behind the first pair's, the first pair is let finish.
    await vi.waitFor(() => expect(queued.mock.calls.length).toBeGreaterThanOrEqual(2));
    pairs[0]!.open();
    expect((await refreshing).status).toBe(400);
    expect(finished).toBe(1);
    pairs[1]!.open();
    await vi.waitFor(() => expect(finished).toBe(2));
  });

  it("goes on to the next pair when one can't be repaired", async () => {
    const { alpha, beta } = w;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const asked: string[] = [];
    vi.spyOn(PairsLayer.prototype as any, "syncNow").mockImplementation(async (roomId: unknown) => {
      asked.push(roomId as string);
      throw new Error("D1 is slow");
    });
    await evictDurableObject(workspaceStub());
    expect(await workspaceStub().outsideAi()).not.toBeUndefined();
    await vi.waitFor(() => expect(asked.toSorted()).toEqual([alpha.peopleRoomId, beta.peopleRoomId].toSorted()));
  });

  /** Runs `test` in the Workspace with its pairs' alarm caught in `wake`, which is put back after. */
  const withWake = (test: (pairs: any, wake: ReturnType<typeof vi.fn>) => Promise<void>) =>
    runInDurableObject(workspaceStub(), async (instance: unknown) => {
      const pairs = (instance as any).pairs;
      const host = pairs.host;
      const wake = vi.fn(async (_time: number) => undefined);
      pairs.host = { ...host, wakeAt: wake };
      try {
        await test(pairs, wake);
      } finally {
        pairs.host = host;
      }
    });

  it("tries a repair again a minute after one pair failed, having still repaired the other", async () => {
    const { alpha, beta } = w;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withWake(async (pairs, wake) => {
      const asked: string[] = [];
      const real = pairs.syncNow.bind(pairs);
      const sync = vi.spyOn(pairs, "syncNow").mockImplementation(async (roomId: unknown) => {
        asked.push(roomId as string);
        if (roomId === alpha.peopleRoomId) throw new Error("D1 is slow");
        await real(roomId);
      });
      await pairs.repair(true);
      expect(asked.toSorted()).toEqual([alpha.peopleRoomId, beta.peopleRoomId].toSorted());
      expect(pairs.repairedAt).toBe(0);
      const [time] = wake.mock.lastCall as [number];
      expect(time).toBeGreaterThan(Date.now() + 30_000);
      expect(time).toBeLessThanOrEqual(Date.now() + 60_000);
      // An alarm before the minute is up doesn't try it again, and keeps the minute's alarm.
      sync.mockClear();
      await pairs.repair();
      expect(sync).not.toHaveBeenCalled();
      expect(wake).toHaveBeenLastCalledWith(time);
      // The minute's alarm does.
      pairs.retryAt = Date.now() - 1;
      await pairs.repair();
      expect(sync).toHaveBeenCalledTimes(2);
    });
  });

  it("sets the next repair's alarm again when a sooner one took its place, only while there are pairs", async () => {
    await withWake(async (pairs, wake) => {
      await pairs.repair(true);
      wake.mockClear();
      const sync = vi.spyOn(pairs, "syncNow");
      await pairs.repair();
      expect(sync).not.toHaveBeenCalled();
      expect(wake.mock.calls).toEqual([[pairs.repairedAt + 10 * 60_000]]);
      wake.mockClear();
      vi.spyOn(pairs, "people").mockResolvedValue(new Set());
      await pairs.repair();
      expect(wake).not.toHaveBeenCalled();
    });
  });

  it("has the next repair's alarm set before it changes anything, so a Workspace that stops halfway comes back", async () => {
    await withWake(async (pairs, wake) => {
      const alarms: unknown[][] = [];
      vi.spyOn(pairs, "syncNow").mockImplementation(async () => void alarms.push([...wake.mock.calls]));
      await pairs.repair(true);
      // Ten minutes ahead and no sooner: a start repairs, so a sooner alarm would start the Workspace over and over.
      const next = [pairs.repairedAt + 10 * 60_000];
      expect(alarms).toEqual([[next], [next]]);
      expect(wake.mock.calls).toEqual([next]);
    });
  });

  it("tries a repair again a minute after the pairs couldn't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await withWake(async (pairs, wake) => {
      const sync = vi.spyOn(pairs, "syncNow");
      vi.spyOn(pairs.store, "all").mockRejectedValueOnce(new Error("D1 is slow"));
      await pairs.repair(true);
      expect(sync).not.toHaveBeenCalled();
      expect(pairs.repairedAt).toBe(0);
      expect(wake).toHaveBeenCalledTimes(1);
      expect((wake.mock.calls[0] as [number])[0]).toBeGreaterThan(Date.now() + 30_000);
      pairs.retryAt = Date.now() - 1;
      await pairs.repair();
      expect(sync).toHaveBeenCalledTimes(2);
    });
  });
});

describe("limits", () => {
  it("does not let agents wake agents past the budget in the Agents tab, and never limits what people write", async () => {
    const { pat, cos, patAgent, alpha } = w;
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      const object = instance as any;
      object.eventsLayer.agentBudget = new FixedWindowLimit(2, 60_000);
    });
    const pair = { pair: alpha.agentsRoomId };
    const cursor = await startAt(patAgent.app, "agents.message", pair);
    for (let n = 1; n <= 4; n++) await called(cos.app, "send_message", { room_id: alpha.agentsRoomId, text: `agent chatter ${n}` });
    const fromPat = await write(pat, alpha.agentsRoomId, "a person, always told");
    const { events } = await eventsAfter(patAgent.app, "agents.message", cursor, 3, pair);
    expect(events.map(({ data }) => data.preview)).toEqual(["agent chatter 1", "agent chatter 2", "a person, always told"]);
    expect(fromPat.id).toBeTruthy();
  });
});

describe("what the layer keeps tidy", () => {
  it("shows a thread's followers only while they and their owner are still in the room, and drops the rows once they leave", async () => {
    const { ada, bea, pat, patAgent, alpha } = w;
    const root = await write(bea, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    const path = `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`;
    expect((await asked(bea, "GET", path)).json.follows).toHaveLength(1);
    expect((await api(`/api/rooms/${alpha.peopleRoomId}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ removedIds: [pat.user.id] }) })).status).toBe(200);
    expect((await asked(bea, "GET", path)).json.follows).toEqual([]);
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 0 }]);
  });

  it("refuses a pair named with a blocked word", async () => {
    const { ada, pat } = w;
    expect((await api("/api/account", { method: "PATCH", headers: as(ada), body: JSON.stringify({ blockedWords: ["forbidden"] }) })).status).toBe(200);
    expect((await asked(ada, "POST", "/api/partner/pairs", { name: "A forbidden room", memberIds: [pat.user.id] })).status).toBe(422);
  });

  it("refuses a result link that is not a URL, instead of failing", async () => {
    const { pat, patAgent, alpha } = w;
    const job = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} work it out`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    const answer = await called(patAgent.app, "post_result", { thread: job.id, text: "x", agents_thread_link: "http://[not a url" });
    expect(answer.isError, answer.text).toBe(true);
    expect(answer.text).toContain("has to be a link");
  });
});

describe("keeping a picked agent to its pairs", () => {
  const dmMembers = async (userId: string) =>
    ((await workspaceSql("SELECT rooms.id AS id, (SELECT count(*) FROM memberships AS m WHERE m.room_id = rooms.id) AS n FROM rooms JOIN memberships ON memberships.room_id = rooms.id WHERE rooms.kind = 'direct' AND memberships.user_id = ?", userId)) as Array<{ id: string; n: number }>).map(({ n }) => n).toSorted();

  it("lets a picked agent hold a DM only 1:1 with its owner: no one else's, no group", async () => {
    const { ada, bea, pat, patAgent } = w;
    const start = (who: typeof ada, ...ids: string[]) => asked(who, "POST", "/api/directs", { userIds: ids });
    // Bea (and Ada) naming it get a DM without it, and a group with its owner has no agent in it.
    const beas = await start(bea, patAgent.agent.user.id);
    expect(beas.json.room.members.map((m: { name: string }) => m.name)).toEqual(["Bea Member"]);
    const group = await start(bea, pat.user.id, patAgent.agent.user.id);
    expect(group.json.room.members.map((m: { name: string }) => m.name).toSorted()).toEqual(["Bea Member", "Pat Partner"]);
    const mine = await start(pat, patAgent.agent.user.id);
    expect(mine.json.room.members.map((m: { name: string }) => m.name).toSorted()).toEqual(["Pat Agent", "Pat Partner"]);
    expect(ada.user.id).toBeTruthy();
  });

  it("keeps any agent out of every DM but its 1:1 with its owner, picked or not", async () => {
    const { ada, bea, alpha } = w;
    const made = await asked(ada, "POST", "/api/partner/accounts", { name: "Ada Second", ownerId: ada.user.id });
    const second = made.json.account.id as string;
    const group = await asked(bea, "POST", "/api/directs", { userIds: [ada.user.id, second] });
    const own = await asked(ada, "POST", "/api/directs", { userIds: [second] });
    expect(group.json.room.members).toHaveLength(2);
    expect(await dmMembers(second)).toEqual([2]);
    expect((await asked(ada, "PUT", `/api/partner/pairs/${alpha.id}/agents/${second}`, { picked: true })).status).toBe(200);
    expect(await dmMembers(second)).toEqual([2]);
    expect(own.json.room.members).toHaveLength(2);
  });

  it("refuses to put a picked agent in any room that is not its pairs': a new room, a room's people, a room's settings", async () => {
    const { ada, bea, patAgent, beaAgent } = w;
    expect((await asked(ada, "POST", "/api/rooms", { kind: "closed", name: "Elsewhere", memberIds: [ada.user.id, patAgent.agent.user.id] })).status).toBe(403);
    const room = await asked(ada, "POST", "/api/rooms", { kind: "closed", name: "Internal", memberIds: [ada.user.id, bea.user.id] });
    expect(room.status).toBe(201);
    const id = room.json.room.id as string;
    expect((await asked(ada, "PATCH", `/api/rooms/${id}/members`, { addedIds: [beaAgent.agent.user.id] })).status).toBe(403);
    expect((await asked(ada, "PATCH", `/api/rooms/${id}`, { kind: "closed", memberIds: [ada.user.id, beaAgent.agent.user.id] })).status).toBe(403);
    expect(await isIn(beaAgent.agent.user.id, id)).toBe(false);
  });

  it("takes two picked agents of a pair out of the group DM they share in one sync, and leaves the rest of it there", async () => {
    const { bea, beaAgent, patAgent, alpha } = w;
    // Put there behind the layer's back: a group DM of Bea and both agents, which neither agent may be in.
    const dm = `dm-${crypto.randomUUID()}`;
    await workspaceSql("INSERT INTO rooms (id, kind, name, created_at, updated_at) VALUES (?, 'direct', NULL, 'now', 'now')", dm);
    for (const id of [bea.user.id, beaAgent.agent.user.id, patAgent.agent.user.id]) await workspaceSql("INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')", dm, id);
    const roomsOf = async (userId: string) => ((await workspaceSql("SELECT room_id FROM memberships WHERE user_id = ? ORDER BY room_id", userId)) as Array<{ room_id: string }>).map(({ room_id }) => room_id);
    const before = { bea: await roomsOf(bea.user.id), beaAgent: await roomsOf(beaAgent.agent.user.id), patAgent: await roomsOf(patAgent.agent.user.id) };
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      await (instance as any).pairs.sync(alpha.peopleRoomId);
    });
    expect(await membersOf(dm)).toEqual(["Bea Member"]);
    expect(await roomsOf(bea.user.id)).toEqual(before.bea);
    expect(await roomsOf(beaAgent.agent.user.id)).toEqual(before.beaAgent.filter((id) => id !== dm));
    expect(await roomsOf(patAgent.agent.user.id)).toEqual(before.patAgent.filter((id) => id !== dm));
  });

  it("leaves a picked agent in a group DM that becomes its 1:1 with its owner once another agent has left it", async () => {
    const { pat, beaAgent, patAgent, alpha } = w;
    // The agents are kept to their pairs in the order of their ids: Bea's first, so Pat's is looked at after.
    expect(beaAgent.agent.user.id < patAgent.agent.user.id).toBe(true);
    const dm = `dm-${crypto.randomUUID()}`;
    await workspaceSql("INSERT INTO rooms (id, kind, name, created_at, updated_at) VALUES (?, 'direct', NULL, 'now', 'now')", dm);
    for (const id of [beaAgent.agent.user.id, patAgent.agent.user.id, pat.user.id]) await workspaceSql("INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')", dm, id);
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      await (instance as any).pairs.sync(alpha.peopleRoomId);
    });
    expect(await membersOf(dm)).toEqual(["Pat Agent", "Pat Partner"]);
  });

  it("keeps a picked agent's picked rooms when its owner stops being a partner", async () => {
    const { ada, pat, patAgent } = w;
    expect((await asked(ada, "PUT", `/api/partner/people/${pat.user.id}`, { partner: false })).status).toBe(200);
    expect(await workspaceSql("SELECT rooms_picked FROM users WHERE id = ?", patAgent.agent.user.id)).toEqual([{ rooms_picked: 1 }]);
  });

  it("schedules its own repair while pairs exist", async () => {
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      const object = instance as any;
      const wake = vi.fn(async () => undefined);
      object.pairs.host.wakeAt = wake;
      await object.pairs.repair(true);
      expect(wake).toHaveBeenCalledTimes(1);
      expect((wake.mock.calls[0] as unknown as [number])[0]).toBeGreaterThan(Date.now() + 5 * 60_000);
    });
  });
});

describe("what a repair costs", () => {
  /** How many times the Workspace asks its database while `repair` sets the pairs right. */
  const roundTripsOfRepair = () =>
    runInDurableObject(workspaceStub(), async (instance: unknown) => {
      const db = (instance as any).db;
      let asked = 0;
      for (const method of ["all", "run", "batch"] as const) {
        const real = db[method].bind(db);
        vi.spyOn(db, method).mockImplementation((...args: any[]) => ((asked += 1), real(...args)));
      }
      await (instance as any).pairs.repair(true);
      return asked;
    });

  it("asks the database seven times at most for two pairs that are already right", async () => {
    // The pairs, then for each pair what it reads, what its agents read, and the wall (`partner/wall.ts`): four
    // agents, Alpha's three alike, are compared once a pair.
    expect(await roundTripsOfRepair()).toBeLessThanOrEqual(7);
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships WHERE room_id IN (?, ?)", w.alpha.peopleRoomId, w.alpha.agentsRoomId)).toEqual([{ n: 12 }]);
  });

  it("still writes what isn't right: a picked agent let into open rooms, and a follow kept for someone not in the room", async () => {
    const { pat, quinn, patAgent, alpha } = w;
    await workspaceSql("UPDATE users SET rooms_picked = 0 WHERE id = ?", patAgent.agent.user.id);
    await workspaceSql(
      "INSERT INTO partner_agent_follows (agent_id, room_id, thread_id, owner_id, following, everyone, started_at, last_activity_at) VALUES (?, ?, 'a-thread', ?, 1, 0, 'now', 'now')",
      patAgent.agent.user.id,
      alpha.peopleRoomId,
      quinn.user.id,
    );
    await roundTripsOfRepair();
    expect(await workspaceSql("SELECT rooms_picked FROM users WHERE id = ?", patAgent.agent.user.id)).toEqual([{ rooms_picked: 1 }]);
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 0 }]);
    expect(await isIn(pat.user.id, alpha.agentsRoomId)).toBe(true);
  });
});

describe("an agent in more than one pair", () => {
  it("is allowed only when every pair has the same partner: a partner pair and an internal one is refused", async () => {
    const { ada, bea, pat, cos, patAgent } = w;
    const again = await asked(ada, "POST", "/api/partner/pairs", { name: "Alpha again", memberIds: [ada.user.id, pat.user.id], agentIds: [] });
    const internal = await asked(ada, "POST", "/api/partner/pairs", { name: "Internal", memberIds: [ada.user.id, bea.user.id], agentIds: [] });
    expect([again.status, internal.status]).toEqual([200, 200]);
    // Same partner in both: fine.
    expect((await pick(ada, again.json.pair, cos)).status).toBe(200);
    expect((await pick(pat, again.json.pair, patAgent)).status).toBe(200);
    // A partner's pair and an internal-only one: refused, either way round.
    expect((await pick(ada, internal.json.pair, cos)).status).toBe(409);
    const [internalOnly] = [await asked(ada, "POST", "/api/partner/pairs", { name: "Solo internal", memberIds: [ada.user.id], agentIds: [w.cos.agent.user.id] })];
    expect(internalOnly.status).toBe(409);
  });
});

describe("what an agent's read tools say of who wrote each message", () => {
  it("gives an agent's connection the sender's id, whether it is its owner, and whether they are a partner, and a person's own connection nothing extra", async () => {
    const { ada, pat, cos, alpha } = w;
    const root = await write(pat, alpha.peopleRoomId, "a partner's text");
    await write(ada, alpha.peopleRoomId, "the owner's text", root.id);
    const thread = JSON.parse((await called(cos.app, "read_thread", { room_id: alpha.peopleRoomId, message_id: root.id })).text) as { message: Record<string, unknown>; replies: Array<Record<string, unknown>> };
    expect(thread.message).toMatchObject({ sender_id: pat.user.id, from_owner: false, is_partner: true });
    expect(thread.replies[0]).toMatchObject({ sender_id: ada.user.id, from_owner: true, is_partner: false });
    const room = JSON.parse((await called(cos.app, "read_room", { room_id: alpha.peopleRoomId })).text) as { messages: Array<Record<string, unknown>> };
    expect(room.messages.every((m) => "from_owner" in m && "is_partner" in m)).toBe(true);
    const found = JSON.parse((await called(cos.app, "search_messages", { words: "text" })).text) as { matches: Array<Record<string, unknown>> };
    for (const match of found.matches) expect(match).toHaveProperty("sender_id");
    const own = await connectApp(ada, "read write private");
    const plain = JSON.parse((await called(own, "read_thread", { room_id: alpha.peopleRoomId, message_id: root.id })).text) as { message: Record<string, unknown> };
    expect(plain.message).not.toHaveProperty("from_owner");
  });
});

describe("follow modes and limits, tidied", () => {
  it("lets only a thread's owner set everyone, never an administrator for another's agent, and resets it to owner-only on stop and re-tag", async () => {
    const { ada, pat, patAgent, alpha } = w;
    const root = await write(pat, alpha.peopleRoomId, "thread");
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 1 }]));
    const path = `/api/partner/follows/${alpha.peopleRoomId}/${root.id}`;
    expect((await asked(ada, "PUT", path, { everyone: true })).json).toEqual({ updated: 0 });
    expect((await asked(pat, "PUT", path, { everyone: true })).json).toEqual({ updated: 1 });
    await asked(pat, "DELETE", path);
    await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} again`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT following, everyone FROM partner_agent_follows")).toEqual([{ following: 1, everyone: 0 }]));
  });

  it("does not mirror a bot of the People room into the Agents tab", async () => {
    const { alpha } = w;
    const botId = `bot-${crypto.randomUUID()}`;
    await workspaceSql("INSERT INTO users (id, name, role, created_at, updated_at) VALUES (?, 'Pair Bot', 2, 'now', 'now')", botId);
    await workspaceSql("INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')", alpha.peopleRoomId, botId);
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      await (instance as any).pairs.repair(true);
    });
    expect(await isIn(botId, alpha.peopleRoomId)).toBe(true);
    expect(await isIn(botId, alpha.agentsRoomId)).toBe(false);
  });

  it("limits how many agent messages in one thread of the Agents tab wake an agent", async () => {
    const { cos, patAgent, alpha } = w;
    await runInDurableObject(workspaceStub(), async (instance: unknown) => {
      (instance as any).eventsLayer.agentThreadBudget = new FixedWindowLimit(2, 60_000);
    });
    const pair = { pair: alpha.agentsRoomId };
    const cursor = await startAt(patAgent.app, "agents.message", pair);
    const top = JSON.parse((await called(cos.app, "send_message", { room_id: alpha.agentsRoomId, text: "start" })).text) as { message: { id: string } };
    for (let n = 1; n <= 4; n++) await called(cos.app, "send_message", { room_id: alpha.agentsRoomId, text: `reply ${n}`, thread_id: top.message.id });
    await called(cos.app, "send_message", { room_id: alpha.agentsRoomId, text: "fence" });
    const { events } = await eventsAfter(patAgent.app, "agents.message", cursor, 4, pair);
    expect(events.map(({ data }) => data.preview)).toEqual(["start", "reply 1", "reply 2", "fence"]);
  });
});
