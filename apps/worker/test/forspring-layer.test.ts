import type { WorkspaceServerFrame } from "@ember/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/migrations";
import { PRESENCE_GATHERING_MS } from "../src/presence";
import { as, directoryNames, isIn, joinMember, roomNames, world } from "./partner-support";
import { api, createRoom, freshDeploy, openWorkspaceSocket, workspaceSql, workspaceStub } from "./support";

// The tripwire for merging upstream Ember (docs/forspring-upstream-sync.md). Our partner layer hooks into
// Ember's own code at the narrow places docs/forspring-layer.md lists. Each test here exercises one hook
// through what a partner can and can't see, and fails with the hook it names, so that an upstream
// change that moves or removes one is caught by this suite, and not by a partner. Reaching one of these
// failures after a merge means: open docs/forspring-layer.md, find the row, and put the hook back.

beforeEach(freshDeploy);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a failure of the hook `hook` says, where to find it, and what a partner would see if it stayed lost. */
const lost = (hook: string, file: string, consequence: string) => `UPSTREAM SYNC: the hook "${hook}" in ${file} no longer does its job: ${consequence}. See docs/forspring-layer.md.`;

describe("The Forspring layer's hooks into Ember", () => {
  it("migrations.ts / MIGRATIONS: the partner migration is listed and applied", async () => {
    expect(MIGRATIONS.some(({ name, scope }) => name === "0500_forspring_partner_role.sql" && scope === "workspace"), lost("MIGRATIONS entry", "apps/worker/src/migrations.ts", "users has no partner column")).toBe(true);
    await world();
    expect(await workspaceSql("SELECT count(*) AS n FROM users WHERE partner = 1"), lost("MIGRATIONS entry", "migrations.ts", "no one is a partner")).toEqual([{ n: 2 }]);
  });

  it("index.ts / apiAction: the partner routes are asked before Ember's own", async () => {
    const { ada, pat } = await world();
    const response = await api(`/api/partner/people/${pat.user.id}`, { method: "PUT", headers: as(ada), body: JSON.stringify({ partner: true }) });
    expect(response.status, lost("partnerAction", "apps/worker/src/index.ts apiAction", "/api/partner/... answers nothing")).toBe(200);
  });

  it("workspace-store.ts / createMember: someone who joins as a partner is put in no room", async () => {
    const { pat } = await world();
    expect(await roomNames(pat), lost("createMember's grant", "apps/worker/src/workspace-store.ts createMember", "a new partner is in every open room")).toEqual(["alpha"]);
  });

  it("workspace.ts / addMember: an invited partner is welcomed by no one and welcomes no one", async () => {
    const { ada, pat } = await world();
    expect(await roomNames(ada), lost("addMember's welcomes", "apps/worker/src/workspace.ts addMember", "a partner has a DM with each member")).not.toContainEqual(expect.stringContaining("Pat Partner"));
    const dee = await joinMember("Dee Member");
    expect(await roomNames(dee), lost("WELCOMERS filter in welcomers()", "apps/worker/src/workspace-store.ts welcomers", "a partner welcomes a newcomer and shows them to the partner")).not.toContainEqual(expect.stringContaining("Pat Partner"));
    expect(await directoryNames(pat)).not.toContain("Dee Member");
  });

  it("workspace-store.ts / GRANT_ROOM_TO_ACTIVE_USERS and GRANT_OPEN_ROOMS_TO_UNBANNED: rooms_picked keeps partners out of new and opened rooms", async () => {
    const { ada, pat, beta } = await world();
    const town = await createRoom("town hall", { as: ada });
    expect(await isIn(pat.user.id, town.id), lost("rooms_picked IS NULL in GRANT_ROOM_TO_ACTIVE_USERS", "apps/worker/src/workspace-store.ts", "a new open room takes in every partner")).toBe(false);
    await api(`/api/rooms/${beta.id}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ kind: "open" }) });
    expect(await isIn(pat.user.id, beta.id), lost("room opening grant", "apps/worker/src/workspace-store.ts changeRoom", "opening a room takes in every partner")).toBe(false);
    await api(`/api/users/${pat.user.id}/ban`, { method: "POST", headers: as(ada) });
    await api(`/api/users/${pat.user.id}/ban`, { method: "DELETE", headers: as(ada) });
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships JOIN rooms ON rooms.id = memberships.room_id WHERE rooms.kind = 'open' AND memberships.user_id = ?", pat.user.id), lost("rooms_picked IS NULL in GRANT_OPEN_ROOMS_TO_UNBANNED", "apps/worker/src/workspace-store.ts", "lifting a ban puts a partner in every open room")).toEqual([{ n: 0 }]);
  });

  it("workspace-store.ts / directory, mentionable, directPeople, availableAgents: lists show a partner only whom they share a room with", async () => {
    const { pat } = await world();
    expect(await directoryNames(pat), lost("directory filter", "apps/worker/src/workspace-store.ts directory", "a partner sees the whole people directory")).toEqual(["Ada Admin", "Bea Member", "Pat Partner"]);
    const prompt = await (await api("/api/autocompletable/users?filter=", { headers: as(pat) })).text();
    expect(prompt, lost("mentionable filter", "apps/worker/src/workspace-store.ts mentionable", "a partner's @ list offers everyone")).not.toContain("Cy Member");
    const agents = (await (await api("/api/agents", { headers: as(pat) })).json()) as { agents: unknown[] };
    expect(agents.agents, lost("availableAgents filter", "apps/worker/src/workspace-store.ts availableAgents", "Available Agents lists agents outside the partner's rooms")).toEqual([]);
  });

  it("workspace-store.ts / notifyingMentions: a partner can't use @everyone", async () => {
    const { ada, pat } = await world();
    const town = await createRoom("town hall", { as: ada });
    await workspaceSql("INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')", town.id, pat.user.id);
    expect(await workspaceStub().notifyingMentions(town.id, pat.user.id), lost("notifyingMentions", "apps/worker/src/workspace-store.ts", "a partner may notify everyone")).not.toContain("everyone");
  });

  it("workspace.ts / mayCreateRoomsAs: a partner can't create rooms", async () => {
    const { pat } = await world();
    expect((await api("/api/rooms", { method: "POST", headers: as(pat), body: JSON.stringify({ kind: "open", name: "mine" }) })).status, lost("mayCreateRoomsAs", "apps/worker/src/workspace.ts", "a partner makes rooms")).toBe(403);
  });

  it("workspace.ts / person, avatarOwner, isListedTo: a partner can't open the page or avatar of someone they can't see", async () => {
    const { ada, cy, pat } = await world();
    expect((await api(`/api/users/${cy.user.id}`, { headers: as(pat) })).status, lost("person", "apps/worker/src/workspace.ts person", "a partner opens anyone's page")).toBe(404);
    const [avatar] = ((await (await api("/api/users", { headers: as(ada) })).json()) as { users: Array<{ id: string; avatarUrl: string }> }).users.filter(({ id }) => id === cy.user.id);
    expect((await api(avatar!.avatarUrl, { headers: as(pat) })).status, lost("avatarOwner", "apps/worker/src/workspace.ts avatarOwner", "a partner loads anyone's avatar")).toBe(404);
    expect((await api(`/api/users/${cy.user.id}/report`, { method: "POST", headers: as(pat), body: JSON.stringify({ reason: "x" }) })).status, lost("isListedTo", "apps/worker/src/workspace.ts isListedTo", "a partner can report or block anyone")).toBe(404);
  });

  it("workspace.ts / startDirect: a partner's DM holds only people they share a room with", async () => {
    const { bea, cy, pat, quinn } = await world();
    const room = (await (await api("/api/directs", { method: "POST", headers: as(pat), body: JSON.stringify({ userIds: [cy.user.id] }) })).json()) as { room: { members: unknown[] } };
    expect(room.room.members, lost("startDirect / directMembers", "apps/worker/src/workspace.ts startDirect", "a partner starts a DM with anyone")).toHaveLength(1);
    const group = (await (await api("/api/directs", { method: "POST", headers: as(bea), body: JSON.stringify({ userIds: [pat.user.id, quinn.user.id] }) })).json()) as { room: { members: unknown[] } };
    expect(group.room.members, lost("startDirect / directMembers", "apps/worker/src/workspace.ts startDirect", "two partners who share no room are put in one DM")).toHaveLength(2);
  });

  it("workspace.ts / changeRole: a partner can't be made an administrator", async () => {
    const { ada, pat } = await world();
    const response = await api(`/api/account/users/${pat.user.id}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ role: "administrator" }) });
    expect(response.status, lost("changeRole", "apps/worker/src/workspace.ts changeRole", "a partner becomes an administrator")).toBe(403);
  });

  it("workspace.ts / broadcast and presence.ts: frames about one person don't reach a partner who shares no room with them", async () => {
    const { bea, cy, pat } = await world();
    const tab = await openWorkspaceSocket(pat);
    tab.send(JSON.stringify({ type: "presence.active", active: true }));
    const cys = await openWorkspaceSocket(cy);
    cys.send(JSON.stringify({ type: "presence.active", active: true }));
    await api("/api/users/me/profile", { method: "PATCH", headers: as(cy), body: JSON.stringify({ name: "Cy Renamed" }) });
    await api("/api/users/me/profile", { method: "PATCH", headers: as(bea), body: JSON.stringify({ name: "Bea Renamed" }) });
    await sleep(PRESENCE_GATHERING_MS * 2);
    tab.send(JSON.stringify({ type: "ping", nonce: "end" }));
    const heard: WorkspaceServerFrame[] = [];
    for (let frame = await tab.next(); frame.type !== "pong"; frame = await tab.next()) heard.push(frame);
    const updated = heard.flatMap((frame) => (frame.type === "user.updated" ? [frame.user.name] : []));
    expect(updated, lost("broadcast / hiddenFromFrame", "apps/worker/src/workspace.ts broadcast", "a partner hears of people they can't see")).toEqual(["Bea Renamed"]);
    const present = heard.flatMap((frame) => (frame.type === "presence" ? [...frame.active, ...frame.away] : []));
    expect(present, lost("Presence.tellChanges / sendPresence", "apps/worker/src/presence.ts", "a partner is told who is active outside their rooms")).not.toContain(cy.user.id);
  });
});
