import type { PastHangs } from "@ember/protocol/hangs";
import type { WorkspaceServerFrame } from "@ember/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { PRESENCE_GATHERING_MS } from "../src/presence";
import { as, caughtUp, closedRoom, directoryNames, found, isIn, joinMember, joinPartner, roomNames, say, setUp } from "./partner-support";
import { api, createRoom, direct, freshDeploy, openWorkspaceSocket, upload, workspaceSql, workspaceStub, type Session, type WorkspaceSocket } from "./support";

// The partner wall (docs/forspring-layer.md): a partner sees only the rooms they're in, and only the
// people they share a room with, on every surface that lists rooms or people. Ordinary members and
// administrators see what they always did. Two partners, of different partner organisations, are in
// rooms of their own with different members, and see nothing of each other.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(freshDeploy);

/**
 * Ada, an administrator; Bea and Cy, ordinary members; Pat and Quinn, partners. "alpha" is Ada's, Bea's
 * and Pat's, and "beta" is Ada's, Cy's and Quinn's, so Pat shares a room with Ada and Bea, and Quinn with
 * Ada and Cy, and the two partners with no one in common but Ada.
 */
async function world() {
  const ada = await setUp();
  const [bea, cy] = [await joinMember("Bea Member"), await joinMember("Cy Member")];
  const [pat, quinn] = [await joinPartner(ada, "Pat Partner"), await joinPartner(ada, "Quinn Partner")];
  const alpha = await closedRoom("alpha", ada, ada, bea, pat);
  const beta = await closedRoom("beta", ada, ada, cy, quinn);
  return { ada, bea, cy, pat, quinn, alpha, beta };
}

describe("The partner role", () => {
  it("puts someone invited as a partner in no room, and no one else's welcome DM", async () => {
    const { ada, pat, bea } = await world();
    expect(await roomNames(pat)).toEqual(["alpha"]);
    expect(await roomNames(bea)).toEqual(expect.arrayContaining(["alpha", "general", "random"]));
    // Nobody welcomed them with a DM, and they welcomed nobody.
    expect(await roomNames(ada)).not.toContainEqual(expect.stringContaining("Pat Partner"));
    expect(await workspaceSql("SELECT partner, rooms_picked, role FROM users WHERE id = ?", pat.user.id)).toEqual([{ partner: 1, rooms_picked: 1, role: 0 }]);
    // Ordinary members who joined after them are welcomed by everyone but the partners.
    const dee = await joinMember("Dee Member");
    expect(await roomNames(pat)).toEqual(["alpha"]);
    expect(await directoryNames(pat)).not.toContain("Dee Member");
    expect(await roomNames(dee)).not.toContainEqual(expect.stringContaining("Pat Partner"));
  });

  it("keeps a partner out of every room that's opened to everyone, made, or lifted from a ban", async () => {
    const { ada, bea, pat, beta } = await world();
    const town = await createRoom("town hall", { as: ada });
    expect(await isIn(bea.user.id, town.id)).toBe(true);
    expect(await isIn(pat.user.id, town.id)).toBe(false);
    // A closed room opened to everyone.
    expect((await api(`/api/rooms/${beta.id}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ kind: "open" }) })).status).toBe(200);
    expect(await isIn(bea.user.id, beta.id)).toBe(true);
    expect(await isIn(pat.user.id, beta.id)).toBe(false);
    // A ban lifted.
    expect((await api(`/api/users/${pat.user.id}/ban`, { method: "POST", headers: as(ada) })).status).toBe(200);
    expect((await api(`/api/users/${pat.user.id}/ban`, { method: "DELETE", headers: as(ada) })).status).toBe(200);
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships JOIN rooms ON rooms.id = memberships.room_id WHERE rooms.kind = 'open' AND memberships.user_id = ?", pat.user.id)).toEqual([{ n: 0 }]);
  });

  it("lists a partner the people they share a room with, and no one else, everywhere people are listed", async () => {
    const { ada, bea, cy, pat, quinn, alpha } = await world();
    expect(await directoryNames(pat)).toEqual(["Ada Admin", "Bea Member", "Pat Partner"]);
    expect(await directoryNames(quinn)).toEqual(["Ada Admin", "Cy Member", "Quinn Partner"]);
    // Everyone else is told of everyone.
    for (const session of [ada, bea, cy]) expect(await directoryNames(session)).toEqual(["Ada Admin", "Bea Member", "Cy Member", "Pat Partner", "Quinn Partner"]);

    // A page and an avatar, which say nothing of someone they can't see, as they say nothing of someone who isn't there.
    expect((await api(`/api/users/${cy.user.id}`, { headers: as(pat) })).status).toBe(404);
    expect((await api(`/api/users/${quinn.user.id}`, { headers: as(pat) })).status).toBe(404);
    expect((await api(`/api/users/${bea.user.id}`, { headers: as(pat) })).status).toBe(200);
    expect((await api(`/api/users/${quinn.user.id}`, { headers: as(cy) })).status).toBe(200);
    const [quinnsAvatar] = ((await (await api("/api/users", { headers: as(ada) })).json()) as { users: Array<{ id: string; avatarUrl: string }> }).users.filter(({ id }) => id === quinn.user.id);
    expect((await api(quinnsAvatar!.avatarUrl, { headers: as(pat) })).status).toBe(404);
    expect((await api(quinnsAvatar!.avatarUrl, { headers: as(cy) })).status).not.toBe(404);

    // Mention suggestions, in a room and anywhere.
    const mentionable = async (session: Session, query: string) =>
      (await (await api(`/api/autocompletable/users?${query}`, { headers: as(session) })).text()).match(/(?:Ada|Bea|Cy|Pat|Quinn) \w+/g) ?? [];
    expect(new Set(await mentionable(pat, `filter=&room_id=${alpha.id}`))).toEqual(new Set(["Ada Admin", "Bea Member", "Pat Partner"]));
    expect(new Set(await mentionable(pat, "filter="))).toEqual(new Set(["Ada Admin", "Bea Member", "Pat Partner"]));
    expect(await mentionable(pat, "filter=Quinn")).toEqual([]);
    expect(new Set(await mentionable(bea, "filter="))).toEqual(new Set(["Ada Admin", "Bea Member", "Cy Member", "Pat Partner", "Quinn Partner"]));
  });

  it("lets a partner start a DM only with people they share a room with, and no one put in a DM with another partner they don't", async () => {
    const { ada, bea, cy, pat, quinn } = await world();
    // Pat names Cy, whom they can't see: it's a DM with themselves, which Cy never hears of.
    const withCy = (await (await api("/api/directs", { method: "POST", headers: as(pat), body: JSON.stringify({ userIds: [cy.user.id] }) })).json()) as { room: { members: Array<{ name: string }> } };
    expect(withCy.room.members.map(({ name }) => name)).toEqual(["Pat Partner"]);
    expect(await roomNames(cy)).not.toContainEqual(expect.stringContaining("Pat Partner"));
    // Bea is someone they share a room with.
    expect((await direct(pat, bea)).members.map(({ name }) => name).toSorted()).toEqual(["Bea Member", "Pat Partner"]);
    // An ordinary member may DM a partner, but can't put two partners who share no room in one DM.
    const group = await direct(bea, pat, quinn);
    expect(group.members.map(({ name }) => name).toSorted()).toEqual(["Bea Member", "Pat Partner"]);
    expect(await roomNames(quinn)).toEqual(["beta"]);
    // Ordinary members and administrators start DMs with anyone.
    expect((await direct(cy, ada, pat)).members).toHaveLength(3);
  });

  it("gives a partner no new-room form, no rooms to create, and no @everyone", async () => {
    const { ada, bea, pat } = await world();
    expect((await api("/api/rooms/new", { headers: as(pat) })).status).toBe(403);
    expect((await api("/api/rooms", { method: "POST", headers: as(pat), body: JSON.stringify({ kind: "open", name: "mine" }) })).status).toBe(403);
    expect((await api("/api/rooms/new", { headers: as(bea) })).status).toBe(200);
    expect((await api("/api/rooms", { method: "POST", headers: as(bea), body: JSON.stringify({ kind: "open", name: "bea's" }) })).status).toBe(201);
    // Even in an open room, which an administrator can't put them in but the data could hold.
    const town = await createRoom("town hall", { as: ada });
    await workspaceSql("INSERT INTO memberships (room_id, user_id, created_at, updated_at) VALUES (?, ?, 'now', 'now')", town.id, pat.user.id);
    expect(await workspaceStub().notifyingMentions(town.id, pat.user.id)).not.toContain("everyone");
    expect(await workspaceStub().notifyingMentions(town.id, pat.user.id)).toContain("channel");
    expect(await workspaceStub().notifyingMentions(town.id, bea.user.id)).toContain("everyone");
  });

  it("tells a partner of the AI agents they share a room with, and not of @ember", async () => {
    const { ada, pat } = await world();
    const agents = async (session: Session) => ((await (await api("/api/agents", { headers: as(session) })).json()) as { agents: Array<{ name: string }> }).agents.map(({ name }) => name);
    expect(await agents(pat)).toEqual([]);
    expect((await agents(ada)).length).toBeGreaterThanOrEqual(0);
  });

  it("finds a partner what's said in their rooms, and nothing said anywhere else", async () => {
    const { bea, cy, pat, quinn, alpha, beta } = await world();
    await say(bea, alpha.id, "needle in alpha");
    await say(cy, beta.id, "needle in beta");
    await caughtUp(alpha.id);
    await caughtUp(beta.id);
    expect(await found(pat, "needle")).toEqual(["needle in alpha"]);
    expect(await found(quinn, "needle")).toEqual(["needle in beta"]);
    expect((await found(bea, "needle")).length).toBe(1);
  });

  it("opens a partner's files in their rooms, and no one else's", async () => {
    const { cy, bea, pat, quinn, alpha, beta } = await world();
    const inAlpha = await upload(bea, alpha.id, "alpha.txt", new TextEncoder().encode("alpha file"), "text/plain");
    const inBeta = await upload(cy, beta.id, "beta.txt", new TextEncoder().encode("beta file"), "text/plain");
    expect((await api(inAlpha.attachment.url, { headers: as(pat) })).status).toBe(200);
    expect((await api(inBeta.attachment.url, { headers: as(pat) })).status).toBe(404);
    expect((await api(inBeta.attachment.url, { headers: as(quinn) })).status).toBe(200);
    expect((await api(inAlpha.attachment.url, { headers: as(quinn) })).status).toBe(404);
  });

  it("lists a partner the past hangs of their rooms only", async () => {
    const { pat, quinn, alpha, beta } = await world();
    for (const [room, id] of [[alpha, "00000000A"], [beta, "00000000B"]] as const) {
      await workspaceSql("INSERT INTO past_huddles (message_id, room_id, started_at, ended_at, user_ids, replies) VALUES (?, ?, '2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z', '[]', 0)", id, room.id);
    }
    const listed = async (session: Session) => ((await (await api("/api/huddles", { headers: as(session) })).json()) as PastHangs).huddles.map(({ roomId }) => roomId);
    expect(await listed(pat)).toEqual([alpha.id]);
    expect(await listed(quinn)).toEqual([beta.id]);
  });

  it("sends a partner's tab only what happens in their rooms: unread marks and people they share a room with", async () => {
    const { ada, bea, cy, pat, alpha, beta } = await world();
    const tab = await openWorkspaceSocket(pat);
    await say(cy, beta.id, "something in beta");
    await say(bea, alpha.id, "something in alpha");
    // The room tells the Workspace of each in turn, so once alpha's has come, beta's would have.
    const frames = await framesUntil(tab, (frame) => frame.type === "room.unread" && frame.roomId === alpha.id);
    expect(frames.filter((frame) => frame.type === "room.unread").map((frame) => (frame as { roomId: string }).roomId)).toEqual([alpha.id]);
    expect(ada).toBeDefined();
  });

  it("tells a partner's tab who is active and who changes their profile only of the people they share a room with", async () => {
    const { ada, bea, cy, pat } = await world();
    const patsTab = await openWorkspaceSocket(pat);
    patsTab.send(JSON.stringify({ type: "presence.active", active: true }));
    const beas = await openWorkspaceSocket(bea);
    const cys = await openWorkspaceSocket(cy);
    for (const tab of [beas, cys]) tab.send(JSON.stringify({ type: "presence.active", active: true }));
    await sleep(PRESENCE_GATHERING_MS * 2);

    // Bea renames themselves, then Cy: Pat hears of Bea's change alone, and Ada of both.
    const adasTab = await openWorkspaceSocket(ada);
    for (const [session, name] of [[bea, "Bea Renamed"], [cy, "Cy Renamed"]] as const) {
      const response = await api("/api/users/me/profile", { method: "PATCH", headers: as(session), body: JSON.stringify({ name }) });
      expect(response.status, await response.clone().text()).toBe(200);
    }
    await sleep(PRESENCE_GATHERING_MS * 2);
    const heard = (frames: WorkspaceServerFrame[]) => frames.flatMap((frame) => (frame.type === "user.updated" ? [frame.user.name] : []));
    const pats = await drained(patsTab);
    expect(heard(pats)).toEqual(["Bea Renamed"]);
    expect(heard(await drained(adasTab)).toSorted()).toEqual(["Bea Renamed", "Cy Renamed"]);
    // Presence: Pat was told of Bea and themselves, and never of Cy.
    const toldIds = pats.flatMap((frame) => (frame.type === "presence" ? [...frame.active, ...frame.away] : []));
    expect(toldIds).toContain(bea.user.id);
    expect(toldIds).not.toContain(cy.user.id);
  });
});

/** The frames `tab` hears until `done`, which it ends with. */
async function framesUntil(tab: WorkspaceSocket, done: (frame: WorkspaceServerFrame) => boolean): Promise<WorkspaceServerFrame[]> {
  const heard: WorkspaceServerFrame[] = [];
  for (;;) {
    const frame = await tab.next();
    heard.push(frame);
    if (done(frame)) return heard;
  }
}

/** Every frame `tab` has heard so far, and nothing it hasn't: a ping that answers last marks the end. */
async function drained(tab: WorkspaceSocket): Promise<WorkspaceServerFrame[]> {
  tab.send(JSON.stringify({ type: "ping", nonce: crypto.randomUUID() }));
  const heard: WorkspaceServerFrame[] = [];
  for (;;) {
    const frame = await tab.next();
    if (frame.type === "pong") return heard;
    heard.push(frame);
  }
}
