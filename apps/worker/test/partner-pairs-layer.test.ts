import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../src/migrations";
import { setEventPolicy } from "../src/partner/events/policy";
import { as } from "./partner-support";
import { agentWithApp, ownedAccount, rpc, setUpAda, standInForTheInternet } from "./partner-events-support";
import { pairsPolicy } from "../src/partner/pairs/policy";
import { joinPartner } from "./partner-support";
import { asked, called, eventsAfter, makePair, mention, startAt, world, write } from "./partner-pairs-support";
import { api, freshDeploy, workspaceSql } from "./support";

// The tripwire for the paired rooms' hooks (docs/forspring-layer.md, docs/forspring-upstream-sync.md). Each
// test exercises one hook through what it does, and fails naming the hook, so that an upstream change that
// moves or removes one is caught by this suite and not by a partner.

beforeEach(freshDeploy);
afterEach(() => {
  setEventPolicy();
  vi.restoreAllMocks();
});

const lost = (hook: string, file: string, consequence: string) => `UPSTREAM SYNC: the hook "${hook}" in ${file} no longer does its job: ${consequence}. See docs/forspring-layer.md.`;

describe("The paired rooms' hooks into Ember", () => {
  it("migrations.ts / MIGRATIONS: the paired rooms' migration is listed and applied", async () => {
    expect(MIGRATIONS.some(({ name, scope }) => name === "0502_forspring_paired_rooms.sql" && scope === "workspace"), lost("MIGRATIONS entry", "apps/worker/src/migrations.ts", "there is no partner_pairs table")).toBe(true);
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_pairs"), lost("MIGRATIONS entry", "migrations.ts", "no pair can be made")).toEqual([{ n: 0 }]);
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows")).toEqual([{ n: 0 }]);
  });

  it("workspace.ts / changeMembers, changeRoom, leaveRoom: membership of the Agents tab follows the People room", async () => {
    const w = await world();
    const members = (room: string) => workspaceSql("SELECT count(*) AS n FROM memberships WHERE room_id = ?", room);
    const [before] = (await members(w.alpha.agentsRoomId)) as [{ n: number }];
    expect(before.n, lost("pair creation", "apps/worker/src/workspace.ts partnerCall", "a pair has no members")).toBe(6);
    // changeMembers: remove Bea from the People room.
    await api(`/api/rooms/${w.alpha.peopleRoomId}/members`, { method: "PATCH", headers: as(w.ada), body: JSON.stringify({ removedIds: [w.bea.user.id] }) });
    expect(await members(w.alpha.agentsRoomId), lost("changeMembers → pairs.sync", "apps/worker/src/workspace.ts changeMembers", "someone who left the People room stays in the Agents tab")).toEqual([{ n: 4 }]);
    // changeRoom: a closed room's members set in its settings.
    await api(`/api/rooms/${w.alpha.peopleRoomId}`, { method: "PATCH", headers: as(w.ada), body: JSON.stringify({ kind: "closed", memberIds: [w.ada.user.id, w.pat.user.id, w.bea.user.id] }) });
    expect(await members(w.alpha.agentsRoomId), lost("changeRoom → pairs.sync", "apps/worker/src/workspace.ts changeRoom", "the Agents tab does not follow the People room's settings")).toEqual([{ n: 6 }]);
    // leaveRoom.
    await api(`/api/rooms/${w.alpha.peopleRoomId}/membership`, { method: "DELETE", headers: as(w.pat) });
    expect(await members(w.alpha.agentsRoomId), lost("leaveRoom → pairs.sync", "apps/worker/src/workspace.ts leaveRoom", "someone who left stays in the Agents tab")).toEqual([{ n: 4 }]);
  });

  it("workspace.ts / deleteRoom, changeRoom: a room of a pair is neither deleted nor opened", async () => {
    const w = await world();
    expect((await api(`/api/rooms/${w.alpha.peopleRoomId}`, { method: "DELETE", headers: as(w.ada) })).status, lost("deleteRoom guard", "apps/worker/src/workspace.ts deleteRoom", "a pair's room can be deleted, leaving the other behind")).toBe(403);
    expect((await api(`/api/rooms/${w.alpha.peopleRoomId}`, { method: "PATCH", headers: as(w.ada), body: JSON.stringify({ kind: "open" }) })).status, lost("changeRoom guard", "apps/worker/src/workspace.ts changeRoom", "a pair's room can be opened to everyone")).toBe(403);
  });

  it("workspace.ts / mentionable: the People tab's picker offers a person only their own agents", async () => {
    const w = await world();
    const html = await (await api(`/api/autocompletable/users?filter=Agent&room_id=${w.alpha.peopleRoomId}`, { headers: as(w.pat) })).text();
    expect(html, lost("mentionable → pairs.taggable", "apps/worker/src/workspace.ts mentionable", "a person is offered other people's agents to tag")).not.toContain("Bea Agent");
    expect(html).toContain("Pat Agent");
  });

  it("workspace.ts / mentionable, index.ts / mentionable: the @ prompt says whom an owned account belongs to, in the reader's language", async () => {
    const w = await world();
    const prompt = (language: string) => api(`/api/autocompletable/users?filter=Pat Agent&room_id=${w.alpha.peopleRoomId}`, { headers: { ...as(w.pat), "Accept-Language": language } }).then((response) => response.text());
    expect(await prompt("en"), lost("mentionable → withOwners", "apps/worker/src/workspace.ts mentionable", "the @ prompt does not say whose agent it offers")).toContain("agent of Pat");
    expect(await prompt("da-DK,da;q=0.9"), lost("mentionable language", "apps/worker/src/index.ts mentionable", "the @ prompt's words ignore the reader's language")).toContain("agent af Pat");
  });

  it("workspace.ts / constructor setEventPolicy: the pairs' policy decides who is woken", async () => {
    const w = await world();
    const cursor = await startAt(w.patAgent.app, "message.mentioned");
    await write(w.bea, w.alpha.peopleRoomId, `${mention(w.patAgent.agent.user)} hi`);
    const tagged = await write(w.pat, w.alpha.peopleRoomId, `${mention(w.patAgent.agent.user)} hi`);
    const { events } = await eventsAfter(w.patAgent.app, "message.mentioned", cursor);
    expect(events.map(({ data }) => data.messageId), lost("setEventPolicy(pairsPolicy)", "apps/worker/src/workspace.ts constructor", "anyone's tag wakes an agent, or none does")).toEqual([tagged.id]);
  });

  it("workspace.ts / partnerCall (create-account): an agent made later is in no pair until it is picked", async () => {
    const w = await world();
    const made = await api("/api/partner/accounts", { method: "POST", headers: as(w.ada), body: JSON.stringify({ name: "Pat Second", ownerId: w.pat.user.id }) });
    const { account } = (await made.json()) as { account: { id: string } };
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships WHERE user_id = ?", account.id), lost("create-account", "apps/worker/src/partner/layer.ts", "an agent made later is put in rooms nobody picked")).toEqual([{ n: 0 }]);
  });

  it("workspace.ts / applyRoomEvents → pairs.observe: tags and stops in a People thread count while no app is connected", async () => {
    standInForTheInternet();
    setEventPolicy(pairsPolicy);
    const ada = await setUpAda();
    const pat = await joinPartner(ada, "Pat Partner");
    const agent = await ownedAccount(ada, pat, "Pat Agent");
    const pair = await makePair(ada, "Alpha", [ada, pat]);
    await asked(ada, "PUT", `/api/partner/pairs/${pair.id}/agents/${agent.user.id}`, { picked: true });
    await write(pat, pair.peopleRoomId, `${mention(agent.user)} look`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_agent_follows"), lost("observe", "apps/worker/src/workspace.ts applyRoomEvents", "a tag is not remembered when no app is connected")).toEqual([{ n: 1 }]));
  });

  it("outside/tools.ts / registerTools and workspace.ts / partnerAgentCall: an agent that may write has stop_following and post_result", async () => {
    const w = await world();
    const tools = ((await rpc(w.patAgent.app.token, "tools/list")).result.tools as Array<{ name: string }>).map(({ name }) => name);
    expect(tools, lost("registerPairTools", "apps/worker/src/outside/tools.ts registerTools", "agents have no tool to stop following or post a result")).toEqual(expect.arrayContaining(["stop_following", "post_result"]));
    const answer = await called(w.patAgent.app, "stop_following", { thread: "nothing" });
    expect(answer.isError, lost("partnerAgentCall", "apps/worker/src/workspace.ts", "the pair tools reach no Workspace")).toBe(true);
    expect(await agentWithApp(w.ada, w.pat, "Pat Third", "read write private")).toBeTruthy();
  });

  it("events/events.ts, store.ts: the followed flag and the hand-off's pair travel with the event", async () => {
    const w = await world();
    const cursor = await startAt(w.patAgent.app, "message.mentioned");
    const root = await write(w.bea, w.alpha.peopleRoomId, "root");
    await write(w.pat, w.alpha.peopleRoomId, `${mention(w.patAgent.agent.user)} follow`, root.id);
    const reply = await write(w.pat, w.alpha.peopleRoomId, "later", root.id);
    const { events } = await eventsAfter(w.patAgent.app, "message.mentioned", cursor, 2);
    expect(events.at(-1)!.data, lost("record: eventDetails", "apps/worker/src/partner/events/events.ts", "a followed message does not say it is followed")).toMatchObject({ messageId: reply.id, followed: true });
  });
});
