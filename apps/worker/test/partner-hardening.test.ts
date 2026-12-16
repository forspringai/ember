import type { PastHangs } from "@ember/protocol/hangs";
import { MENTION_CONTENT_TYPE, mentionSgid, ROOM_MENTION_CONTENT_TYPE } from "@ember/richtext";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { joiningAsInvitedPartner } from "../src/partner/layer";
import type { Workspace } from "../src/workspace";
import { as, directoryNames, isIn, joinMember, world } from "./partner-support";
import { api, connect, createRoom, freshDeploy, post, workspaceSql, workspaceStub, type Session } from "./support";

// What a review of the partner layer found (docs/forspring-layer.md): each is a hole a partner or an
// administrator's slip could have used to see or reach what the wall keeps apart.

beforeEach(freshDeploy);

const names = (list: Array<{ name: string }>) => list.map(({ name }) => name).toSorted();

describe("The wall's holes, closed", () => {
  it("shows a partner the people of a room's settings only as far as the wall does", async () => {
    const { ada, pat, alpha } = await world();
    const settings = await api(`/api/rooms/${alpha.id}/settings`, { headers: as(pat) });
    if (settings.status === 200) {
      const { people } = (await settings.json()) as { people: Array<{ name: string }> };
      expect(names(people), "a partner's room settings list people they can't see").toEqual(["Ada Admin", "Bea Member", "Pat Partner"]);
    }
    const administrators = (await (await api(`/api/rooms/${alpha.id}/settings`, { headers: as(ada) })).json()) as { people: Array<{ name: string }> };
    expect(administrators.people.length, "an administrator picks from everyone").toBeGreaterThanOrEqual(5);
  });

  it("gives a partner no join code", async () => {
    const { bea, pat } = await world();
    const code = async (session: Session) => ((await (await api("/api/account", { headers: as(session) })).json()) as { joinCode: string | null }).joinCode;
    expect(await code(pat), "a partner is shown the join link's code").toBeNull();
    expect(await code(bea)).not.toBeNull();
  });

  it("refuses to open a room that has a partner in it, so no partner gains the people of every room", async () => {
    const { ada, pat, quinn, beta } = await world();
    const before = await directoryNames(quinn);
    const response = await api(`/api/rooms/${beta.id}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ kind: "open" }) });
    expect(response.status, "a room with a partner in it can be opened").toBe(403);
    expect(await directoryNames(quinn)).toEqual(before);
    expect(await directoryNames(pat)).toEqual(["Ada Admin", "Bea Member", "Pat Partner"]);
  });

  it("puts a partner in a room only as an administrator does, and never two who share no room in one", async () => {
    const { ada, bea, cy, pat, quinn, alpha } = await world();
    const make = (as_: Session, memberIds: string[]) => api("/api/rooms", { method: "POST", headers: as(as_), body: JSON.stringify({ kind: "closed", name: `room ${memberIds.length}${Math.random()}`, memberIds }) });
    expect((await make(bea, [bea.user.id, pat.user.id])).status, "an ordinary member puts a partner in a new room").toBe(403);
    expect((await make(ada, [ada.user.id, pat.user.id, quinn.user.id])).status, "two partners who share no room are put in one room").toBe(403);
    expect((await make(ada, [ada.user.id, pat.user.id, bea.user.id])).status).toBe(201);
    // Adding to a room someone else made.
    const beas = (await (await make(bea, [bea.user.id, cy.user.id, ada.user.id])).json()) as { room: { id: string } };
    const add = (as_: Session, room: string, addedIds: string[]) => api(`/api/rooms/${room}/members`, { method: "PATCH", headers: as(as_), body: JSON.stringify({ addedIds, removedIds: [] }) });
    expect((await add(bea, beas.room.id, [pat.user.id])).status, "a room's creator adds a partner").toBe(403);
    expect((await add(ada, alpha.id, [quinn.user.id])).status, "a second partner who shares no room is added to a room").toBe(403);
    expect((await add(ada, beas.room.id, [pat.user.id])).status).toBe(200);
  });

  it("keeps what a message says from naming people or rooms a partner can't see", async () => {
    const { ada, cy, bea, quinn, beta } = await world();
    const town = await createRoom("town hall", { as: ada });
    const mention = (id: string) => `<action-text-attachment sgid="${mentionSgid(id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
    const roomMention = `<action-text-attachment sgid="${town.id}" content-type="${ROOM_MENTION_CONTENT_TYPE}"></action-text-attachment>`;
    const writer = await connect(beta.id, cy);
    const message = await post(writer, `hello ${mention(bea.user.id)} ${mention(quinn.user.id)} ${roomMention}`);
    expect(message.plainText, "a message in a partner's room names someone who isn't in it").not.toContain("Bea Member");
    expect(message.plainText, "it still names the room's own members").toContain("Quinn Partner");
    expect(message.plainText, "it names a room open to everyone").not.toContain("town hall");
    writer.close();
  });

  it("offers a partner the people they share a room with, chosen before the page is cut, and takes % as itself", async () => {
    const { pat } = await world();
    for (let n = 0; n < 25; n++) await workspaceSql("INSERT INTO users (id, name, status, created_at, updated_at) VALUES (?, ?, 0, 'now', 'now')", `outsider-${n}`, `Aaa Outsider ${String(n).padStart(2, "0")}`);
    const offered = async (query: string) => (await (await api(`/api/autocompletable/users?filter=${encodeURIComponent(query)}`, { headers: as(pat) })).text()).match(/(?:Ada|Bea|Pat|Aaa) \w+/g) ?? [];
    expect(new Set(await offered("")), "a page full of people the partner can't see hides the ones they can").toEqual(new Set(["Ada Admin", "Bea Member", "Pat Partner"]));
    expect(await offered("%")).toEqual([]);
    expect(await offered("_")).toEqual([]);
  });

  it("never gives a partner the open rooms back: not on being restored, not on signing in elsewhere as an invited partner", async () => {
    const { pat } = await world();
    await runInDurableObject(workspaceStub(), (workspace: Workspace) =>
      (workspace as unknown as { store: { restorePerson(...args: unknown[]): Promise<void> } }).store.restorePerson(pat.user.id, "https://issuer.example", "subject", 0, new Date().toISOString()),
    );
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships JOIN rooms ON rooms.id = memberships.room_id WHERE rooms.kind = 'open' AND memberships.user_id = ?", pat.user.id), "restoring a partner puts them in the open rooms").toEqual([{ n: 0 }]);
    await workspaceSql("INSERT INTO users (id, name, email_address, created_at, updated_at) VALUES ('linked', 'Linked', 'linked@partner.example', 'now', 'now')");
    await workspaceSql("INSERT INTO partner_invitations (email_address, invited_by, created_at) VALUES ('linked@partner.example', ?, 'now')", pat.user.id);
    await runInDurableObject(workspaceStub(), (workspace: Workspace) => (workspace as unknown as { db: { batch(statements: unknown[]): Promise<unknown> } }).db.batch(joiningAsInvitedPartner("linked", "Linked@Partner.example")));
    expect(await workspaceSql("SELECT partner, rooms_picked FROM users WHERE id = 'linked'")).toEqual([{ partner: 1, rooms_picked: 1 }]);
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_invitations")).toEqual([{ n: 0 }]);
  });

  it("shows an agent account's owner only to those who are told of the owner, and a past hang's people only as far as the wall does", async () => {
    const { ada, cy, pat, alpha } = await world();
    const made = await api("/api/partner/accounts", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "Cy's agent", ownerId: cy.user.id }) });
    const account = ((await made.json()) as { account: { id: string } }).account;
    expect((await api(`/api/rooms/${alpha.id}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [account.id], removedIds: [] }) })).status).toBe(200);
    const users = async (session: Session) => ((await (await api("/api/users", { headers: as(session) })).json()) as { users: Array<{ id: string; owner?: unknown }> }).users;
    expect((await users(pat)).find(({ id }) => id === account.id), "a partner sees the agent that shares their room").toBeDefined();
    expect((await users(pat)).find(({ id }) => id === account.id)?.owner, "and not the owner they can't see").toBeUndefined();
    expect((await users(ada)).find(({ id }) => id === account.id)?.owner).toBeDefined();
    await workspaceSql("INSERT INTO past_huddles (message_id, room_id, started_at, ended_at, user_ids, replies) VALUES ('00000000X', ?, '2026-12-01T10:00:00.000Z', '2026-12-01T10:05:00.000Z', ?, 0)", alpha.id, JSON.stringify([cy.user.id, pat.user.id]));
    const hangs = ((await (await api("/api/huddles", { headers: as(pat) })).json()) as PastHangs).huddles;
    expect(hangs[0]?.userIds, "a past hang lists someone the partner can't see").toEqual([pat.user.id]);
  });

  it("answers 404 to a person's address that isn't one, not 500", async () => {
    const { ada } = await world();
    expect((await api("/api/partner/people/%E0%A4%A", { method: "PUT", headers: as(ada), body: JSON.stringify({ partner: false }) })).status).toBe(404);
  });

  it("makes no one a partner who is a member already, and unmakes one", async () => {
    const { ada, bea, pat } = await world();
    const set = (who: Session, partner: boolean) => api(`/api/partner/people/${who.user.id}`, { method: "PUT", headers: as(ada), body: JSON.stringify({ partner }) });
    expect((await set(bea, true)).status).toBe(409);
    expect((await set(pat, false)).status).toBe(200);
    expect(await isIn(pat.user.id, (await createRoom("later", { as: ada })).id)).toBe(true);
    expect(await joinMember("Dee Member")).toBeDefined();
  });
});
