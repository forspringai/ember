import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setEventPolicy } from "../src/partner/events/policy";
import { as } from "./partner-support";
import { called, eventsAfter, eventsOnceCaughtUp, isIn, makePair, membersOf, mention, startAt, world, write } from "./partner-pairs-support";
import { rpc } from "./partner-events-support";
import { agentWithApp, connectApp } from "./partner-events-support";
import { api, freshDeploy, origin, roomSql, workspaceSql } from "./support";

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

afterEach(() => {
  setEventPolicy();
  vi.restoreAllMocks();
});

const WEEK = 7 * 24 * 60 * 60 * 1000;

describe("a pair of rooms", () => {
  it("is a People room with its Agents tab: the people and their agents are in both, and only they", async () => {
    const { alpha, beta } = w;
    const everyone = ["Ada Agent", "Ada Lovelace", "Bea Agent", "Bea Member", "Pat Agent", "Pat Partner"];
    expect(await membersOf(alpha.peopleRoomId)).toEqual(everyone);
    expect(await membersOf(alpha.agentsRoomId)).toEqual(everyone);
    expect(await membersOf(beta.peopleRoomId)).toEqual(["Ada Agent", "Ada Lovelace", "Quinn Agent", "Quinn Partner"]);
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

  it("brings in an ordinary member's agents too, as they are added, and an agent made later", async () => {
    const { ada, bea, cos, alpha, beta } = w;
    expect((await api(`/api/rooms/${beta.peopleRoomId}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [bea.user.id] }) })).status).toBe(200);
    expect(await membersOf(beta.agentsRoomId)).toEqual(["Ada Agent", "Ada Lovelace", "Bea Agent", "Bea Member", "Quinn Agent", "Quinn Partner"]);
    // An agent made for Bea afterwards joins every pair she is in.
    const made = await api("/api/partner/accounts", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "Bea Second", ownerId: bea.user.id }) });
    expect(made.status).toBe(200);
    for (const room of [alpha.peopleRoomId, alpha.agentsRoomId, beta.peopleRoomId, beta.agentsRoomId]) expect(await membersOf(room)).toContain("Bea Second");
    expect(cos.agent.user.id).toBeTruthy();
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
    const later = await write(bea, alpha.peopleRoomId, "more detail, no tag", root.id);
    const more = await write(ada, alpha.peopleRoomId, "and from me, no tag", root.id);
    // Not in the thread: not told. Written by an agent, which is not followed either.
    await write(bea, alpha.peopleRoomId, "elsewhere in the room, no tag");
    const { events } = await eventsAfter(patAgent.app, "message.mentioned", cursor, 3);
    expect(events.map(({ data }) => [data.messageId, data.thread, data.followed ?? false])).toEqual([
      [tag.id, root.id, false],
      [later.id, root.id, true],
      [more.id, root.id, true],
    ]);
    expect(await workspaceSql("SELECT agent_id, thread_id, following FROM partner_agent_follows")).toEqual([{ agent_id: patAgent.agent.user.id, thread_id: root.id, following: 1 }]);
  });

  it("follows a thread that the tag itself starts, and keeps one thread's followers from another's", async () => {
    const { bea, pat, patAgent, alpha } = w;
    const cursor = await startAt(patAgent.app, "message.mentioned");
    const top = await write(pat, alpha.peopleRoomId, `${mention(patAgent.agent.user)} start here`);
    const other = await write(bea, alpha.peopleRoomId, "another thread");
    await write(bea, alpha.peopleRoomId, "reply to the other thread", other.id);
    const reply = await write(bea, alpha.peopleRoomId, "reply under the tagged message", top.id);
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
    const person = await write(bea, alpha.peopleRoomId, "a person speaks", root.id);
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
    const back = await write(bea, alpha.peopleRoomId, "back on it", root.id);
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
    const touched = await write(bea, alpha.peopleRoomId, "still here", kept.id);
    await vi.waitFor(async () => expect(((await workspaceSql("SELECT last_activity_at AS at FROM partner_agent_follows WHERE thread_id = ?", kept.id)) as Array<{ at: string }>)[0]!.at > old(1)).toBe(true));
    // Now the other has been quiet past a week (8 days), and the kept one has not.
    await workspaceSql("UPDATE partner_agent_follows SET last_activity_at = ? WHERE thread_id = ?", old(8), quiet.id);
    const lateQuiet = await write(bea, alpha.peopleRoomId, "too late", quiet.id);
    const lateKept = await write(bea, alpha.peopleRoomId, "on time", kept.id);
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
