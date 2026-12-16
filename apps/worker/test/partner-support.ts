import type { Invited, Me, NewWorkspace, Message, RoomId, Sidebar, UserId } from "@ember/protocol";
import { expect } from "vitest";
import { api, connect, cookieOf, createRoom, post, roomSql, shown, workspaceSql, type Session } from "./support";

// What the partner layer's tests share (docs/forspring-layer.md): a workspace with an administrator,
// ordinary members, two partners of different partner organisations, and rooms that put each of them
// where they are, so a test can ask what a partner sees and what they must not.

export const as = (session?: Session | null): Record<string, string> => (session ? { Cookie: session.cookie } : {});

/** Sets Ember up with an administrator, signed in. */
export async function setUp(name = "Ada Admin"): Promise<Session> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name, emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
}

let numbered = 0;

/** Someone who joins with the join link, as an ordinary member, signed in. */
export async function joinMember(name: string): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const response = await api(`/api/join/${joinCode}`, { method: "POST", headers: { "CF-Connecting-IP": `203.0.113.${++numbered % 250}` }, body: JSON.stringify({ name, emailAddress: `${name.toLowerCase().replace(/\W+/g, ".")}@example.com`, password: "correct horse battery" }) });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
}

/** Invites `emailAddress` as a partner, as `administrator`, answering the secret of its link. */
export async function invitePartner(administrator: Session, emailAddress: string): Promise<string> {
  const response = await api("/api/partner/invitations", { method: "POST", headers: as(administrator), body: JSON.stringify({ emailAddresses: [emailAddress] }) });
  expect(response.status, await response.clone().text()).toBe(200);
  const [outcome] = ((await response.json()) as Invited).outcomes;
  if (!outcome || "member" in outcome || !outcome.link) throw new Error("The invitation has no link");
  return new URL(outcome.link).hash.slice("#token=".length);
}

/** Someone who joins with the invitation of an administrator, as a partner, signed in. */
export async function joinPartner(administrator: Session, name: string): Promise<Session> {
  const emailAddress = `${name.toLowerCase().replace(/\W+/g, ".")}@partner.example`;
  const token = await invitePartner(administrator, emailAddress);
  const response = await api("/api/join/invitation", {
    method: "POST",
    headers: { "CF-Connecting-IP": `203.0.113.${++numbered % 250}` },
    body: JSON.stringify({ name, password: "correct horse battery", token }),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
}

/** A room `as` creates, closed to `members` (and them). */
export const closedRoom = (name: string, as: Session, ...members: Session[]) => createRoom(name, { as, closedTo: members.map(({ user }) => user.id) });

/** The people `session` is told of by the people directory, by name. */
export async function directoryNames(session: Session): Promise<string[]> {
  const response = await api("/api/users", { headers: as(session) });
  expect(response.status).toBe(200);
  return ((await response.json()) as { users: Array<{ name: string }> }).users.map(({ name }) => name).toSorted();
}

/** The rooms `session` has in its sidebar, by name, direct messages by who's in them. */
export async function roomNames(session: Session): Promise<string[]> {
  const response = await api("/api/sidebar", { headers: as(session) });
  expect(response.status).toBe(200);
  const { rooms } = (await response.json()) as Sidebar;
  return rooms.map((room) => (room.kind === "direct" ? `dm:${room.members.map(({ name }) => name).toSorted().join("+")}` : room.name)).toSorted();
}

/** Says `body` in `room` as `session`, and waits for the room to confirm it. */
export async function say(session: Session, room: RoomId, body: string): Promise<Message> {
  const client = await connect(room, session);
  const message = await post(client, body);
  client.close();
  return message;
}

/** Whether `userId` is in room `roomId`, by what the Workspace keeps. */
export async function isIn(userId: UserId, roomId: RoomId): Promise<boolean> {
  return (await workspaceSql("SELECT 1 FROM memberships WHERE room_id = ? AND user_id = ?", roomId, userId)).length > 0;
}

/** Waits until room `room` has nothing left in its log for the search index. */
export async function caughtUp(room: RoomId): Promise<void> {
  while ((await roomSql(room, "SELECT seq FROM unindexed_messages WHERE room_id = ?", room)).length > 0) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** The words of the messages `session` finds searching for `words`. */
export async function found(session: Session, words: string): Promise<string[]> {
  const response = await api(`/api/searches?${new URLSearchParams({ q: words })}`, { headers: as(session) });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { matches: Array<{ message: { plainText: string } }> }).matches.map(({ message }) => message.plainText.trim());
}

/**
 * Ada, an administrator; Bea and Cy, ordinary members; Pat and Quinn, partners. "alpha" is Ada's, Bea's
 * and Pat's, and "beta" is Ada's, Cy's and Quinn's, so Pat shares a room with Ada and Bea, and Quinn with
 * Ada and Cy, and the two partners with no one in common but Ada.
 */
export async function world() {
  const ada = await setUp();
  const [bea, cy] = [await joinMember("Bea Member"), await joinMember("Cy Member")];
  const [pat, quinn] = [await joinPartner(ada, "Pat Partner"), await joinPartner(ada, "Quinn Partner")];
  const alpha = await closedRoom("alpha", ada, ada, bea, pat);
  const beta = await closedRoom("beta", ada, ada, cy, quinn);
  return { ada, bea, cy, pat, quinn, alpha, beta };
}

