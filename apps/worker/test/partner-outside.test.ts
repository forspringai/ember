import type { OutsideAnswered } from "@ember/protocol/outside";
import { toBase64url } from "../src/encoding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { as, caughtUp, closedRoom, directoryNames, joinMember, joinPartner, say, setUp } from "./partner-support";
import { api, createRoom, freshDeploy, origin, workspaceSql, type Session } from "./support";

// Partners and the accounts that belong to people, through Outside AI: an AI app connected as a partner,
// or as an account that belongs to one, reaches only the partner's rooms, on every tool; an account that
// belongs to an ordinary member reaches what the member does (docs/forspring-layer.md).

const BACK = "https://claude.example/api/mcp/auth_callback";
const MCP = `${origin}/mcp`;
const VERIFIER = "a-verifier-only-the-app-that-began-has-0123456789";
let challenge: string;
const NO_ROOM = "No room this connection reaches has that id. list_rooms lists the rooms it reaches.";

const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

/** An app connected as `session`, or as the account `account` that belongs to them, answering the token it asks with. */
async function connected(session: Session, account?: string): Promise<string> {
  const registered = await api("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [BACK] }) });
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const ask = { responseType: "code", clientId, redirectUri: BACK, state: "kept", codeChallenge: challenge, codeChallengeMethod: "S256", scope: "read write private", resource: MCP };
  const answered = await api("/api/outside/answers", { method: "POST", headers: as(session), body: JSON.stringify({ ask, allow: true, with: ["private"], ...(account && { as: account }) }) });
  expect(answered.status, await answered.clone().text()).toBe(200);
  const code = new URL(((await answered.json()) as OutsideAnswered).redirectTo).searchParams.get("code")!;
  const exchanged = await api("/oauth/token", form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: BACK, resource: MCP }));
  expect(exchanged.status, await exchanged.clone().text()).toBe(200);
  return ((await exchanged.json()) as { access_token: string }).access_token;
}

/** What the tool `name` answers the app that asks with `token`, called with `given`. */
async function called(token: string, name: string, given: Record<string, unknown> = {}): Promise<{ text: string; isError?: boolean }> {
  const response = await api("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: given } }),
  });
  const text = await response.text();
  const sent = response.headers.get("Content-Type")?.includes("event-stream") ? (text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? "{}") : text;
  const { result } = JSON.parse(sent) as { result: { content: [{ text: string }]; isError?: boolean } };
  return { text: result.content[0].text, isError: result.isError };
}

/** The names of the rooms the app reaches, but the direct messages, which are named for who's in them. */
const roomsOf = async (token: string) => (JSON.parse((await called(token, "list_rooms")).text) as { rooms: Array<{ kind: string; name: string }> }).rooms.filter(({ kind }) => kind !== "direct").map(({ name }) => name).toSorted();

/** Makes an account that belongs to `owner`, as `administrator`, which has to work. */
async function accountOf(administrator: Session, owner: Session, name: string): Promise<{ id: string; name: string; owner: { id: string; name: string }; partner: boolean }> {
  const response = await api("/api/partner/accounts", { method: "POST", headers: as(administrator), body: JSON.stringify({ name, ownerId: owner.user.id }) });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { account: { id: string; name: string; owner: { id: string; name: string }; partner: boolean } }).account;
}

beforeEach(async () => {
  await freshDeploy();
  challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).replace(/=+$/, "");
});
afterEach(() => vi.restoreAllMocks());

async function world() {
  const ada = await setUp();
  expect((await api("/api/account/outside_ai", { method: "PUT", headers: as(ada), body: JSON.stringify({ on: true }) })).status).toBe(200);
  const [bea, cy] = [await joinMember("Bea Member"), await joinMember("Cy Member")];
  const [pat, quinn] = [await joinPartner(ada, "Pat Partner"), await joinPartner(ada, "Quinn Partner")];
  const alpha = await closedRoom("alpha", ada, ada, bea, pat);
  const beta = await closedRoom("beta", ada, ada, cy, quinn);
  return { ada, bea, cy, pat, quinn, alpha, beta };
}

describe("Outside AI as a partner", () => {
  it("reaches a partner's rooms and nothing else, on every tool", async () => {
    const { bea, cy, pat, alpha, beta } = await world();
    await say(bea, alpha.id, "needle in alpha");
    await say(cy, beta.id, "needle in beta");
    await caughtUp(alpha.id);
    await caughtUp(beta.id);
    const token = await connected(pat);
    expect(await roomsOf(token)).toEqual(["alpha"]);
    expect((await called(token, "read_room", { room_id: alpha.id })).isError).toBeFalsy();
    expect(await called(token, "read_room", { room_id: beta.id })).toEqual({ text: NO_ROOM, isError: true });
    expect(await called(token, "read_thread", { room_id: beta.id, message_id: "anything" })).toEqual({ text: NO_ROOM, isError: true });
    const search = JSON.parse((await called(token, "search_messages", { words: "needle" })).text) as { matches: Array<{ text: string }> };
    expect(search.matches.map(({ text }) => text)).toEqual(["needle in alpha"]);
    expect(await called(token, "search_messages", { words: "needle", room_id: beta.id })).toEqual({ text: NO_ROOM, isError: true });
    expect(await called(token, "send_message", { room_id: beta.id, text: "hello" })).toEqual({ text: NO_ROOM, isError: true });
    expect((await called(token, "send_message", { room_id: alpha.id, text: "hello alpha" })).isError).toBeFalsy();
  });
});

describe("Accounts that belong to a person", () => {
  it("are made by administrators, listed with their owner, and shown with the owner's name", async () => {
    const { ada, bea, pat, quinn } = await world();
    const account = await accountOf(ada, pat, "Pat's agent");
    expect(account).toMatchObject({ name: "Pat's agent", owner: { id: pat.user.id, name: "Pat Partner" }, partner: true });
    expect((await api("/api/partner/accounts", { method: "POST", headers: as(bea), body: JSON.stringify({ name: "x", ownerId: bea.user.id }) })).status).toBe(403);
    expect((await api("/api/partner/accounts", { method: "POST", headers: as(ada), body: JSON.stringify({ name: "x", ownerId: "nobody" }) })).status).toBe(404);
    // Administrators list them all, and an owner just theirs.
    const listed = async (session: Session) => ((await (await api("/api/partner/accounts", { headers: as(session) })).json()) as { accounts: Array<{ name: string }> }).accounts.map(({ name }) => name);
    const beas = await accountOf(ada, bea, "Bea's agent");
    expect(await listed(ada)).toEqual(["Bea's agent", "Pat's agent"]);
    expect(await listed(pat)).toEqual(["Pat's agent"]);
    expect(await listed(quinn)).toEqual([]);
    // The directory and the page show the owner, to the administrator.
    const users = ((await (await api("/api/users", { headers: as(ada) })).json()) as { users: Array<{ id: string; owner?: { name: string } }> }).users;
    expect(users.find(({ id }) => id === account.id)?.owner).toEqual({ id: pat.user.id, name: "Pat Partner" });
    expect(users.find(({ id }) => id === beas.id)?.owner).toEqual({ id: bea.user.id, name: "Bea Member" });
    const page = (await (await api(`/api/users/${account.id}`, { headers: as(ada) })).json()) as { person: { owner?: { name: string } } };
    expect(page.person.owner?.name).toBe("Pat Partner");
  });

  it("are kept apart as their owner is: a partner's in no room until put in one, and then only that", async () => {
    const { ada, bea, pat, alpha, beta } = await world();
    const account = await accountOf(ada, pat, "Pat's agent");
    expect(await workspaceSql("SELECT partner, rooms_picked FROM users WHERE id = ?", account.id)).toEqual([{ partner: 1, rooms_picked: 1 }]);
    const open = await createRoom("town hall", { as: ada });
    expect(await workspaceSql("SELECT count(*) AS n FROM memberships WHERE user_id = ?", account.id)).toEqual([{ n: 0 }]);
    // Pat connects an app as their agent, which reaches nothing yet.
    const token = await connected(pat, account.id);
    expect(await roomsOf(token)).toEqual([]);
    expect(open).toBeDefined();
    const added = await api(`/api/rooms/${alpha.id}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [account.id], removedIds: [] }) });
    expect(added.status, await added.clone().text()).toBe(200);
    expect(await roomsOf(token)).toEqual(["alpha"]);
    expect(await called(token, "read_room", { room_id: beta.id })).toEqual({ text: NO_ROOM, isError: true });
    expect(await called(token, "send_message", { room_id: beta.id, text: "no" })).toEqual({ text: NO_ROOM, isError: true });
    expect(bea).toBeDefined();
  });

  it("see what their owner does when the owner is an ordinary member", async () => {
    const { ada, bea, cy } = await world();
    const account = await accountOf(ada, bea, "Bea's agent");
    expect(account.partner).toBe(false);
    const token = await connected(bea, account.id);
    expect(await roomsOf(token)).toEqual(["general", "random"]);
    // An app connected as Bea herself sees her open rooms and alpha; her agent, put in no more than those, sees what Bea's agent is in.
    expect(await roomsOf(await connected(bea))).toEqual(["alpha", "general", "random"]);
    // Cy can't connect an app as Bea's agent, and an administrator can.
    const refused = await api("/api/outside/answers", {
      method: "POST",
      headers: as(cy),
      body: JSON.stringify({ ask: { responseType: "code", clientId: "x", redirectUri: BACK, state: "s", codeChallenge: challenge, codeChallengeMethod: "S256", scope: "read", resource: MCP }, allow: true, as: account.id }),
    });
    expect([403, 422]).toContain(refused.status);
    expect(await roomsOf(await connected(ada, account.id))).toEqual(["general", "random"]);
  });
});

describe("Making someone a partner", () => {
  it("is for administrators, takes the accounts that belong to them along, and is undone the same way", async () => {
    const { ada, bea, pat } = await world();
    const set = (as_: Session, who: Session, partner: boolean) => api(`/api/partner/people/${who.user.id}`, { method: "PUT", headers: as(as_), body: JSON.stringify({ partner }) });
    expect((await set(bea, pat, false)).status).toBe(403);
    expect((await set(ada, ada, true)).status).toBe(403);
    // Bea is in the rooms open to everyone, which making her a partner would have to take her out of.
    expect((await set(ada, bea, true)).status).toBe(409);
    const account = await accountOf(ada, pat, "Pat's agent");
    expect((await set(ada, pat, false)).status).toBe(200);
    expect(await workspaceSql("SELECT partner, rooms_picked FROM users WHERE id IN (?, ?) ORDER BY id", pat.user.id, account.id)).toEqual([
      { partner: 0, rooms_picked: null },
      { partner: 0, rooms_picked: null },
    ]);
    // Pat is an ordinary member now, in every room open to everyone, and told of everyone.
    expect(await directoryNames(pat)).toEqual(["Ada Admin", "Bea Member", "Cy Member", "Pat Partner", "Pat's agent", "Quinn Partner"]);
    // And can't be made an administrator while a partner.
    expect((await set(ada, pat, true)).status).toBe(409);
  });

  it("never lets a partner be an administrator", async () => {
    const { ada, pat } = await world();
    const response = await api(`/api/account/users/${pat.user.id}`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ role: "administrator" }) });
    expect(response.status).toBe(403);
    expect(await workspaceSql("SELECT role FROM users WHERE id = ?", pat.user.id)).toEqual([{ role: 0 }]);
  });
});

describe("The partner card's list", () => {
  it("lists administrators the people they can make partners, and no one else", async () => {
    const { ada, bea, pat } = await world();
    const listed = async (session: Session) => api("/api/partner/people", { headers: as(session) });
    expect((await listed(bea)).status).toBe(403);
    const people = ((await (await listed(ada)).json()) as { people: Array<{ name: string; partner: boolean }> }).people;
    expect(people.find(({ name }) => name === pat.user.name)?.partner).toBe(true);
    expect(people.find(({ name }) => name === bea.user.name)?.partner).toBe(false);
  });
});

describe("Connecting as an account, and what ends it", () => {
  /** The answer to a request to connect as `account`, sent by `session`, with a real client. */
  async function answerAs(session: Session, account: string): Promise<Response> {
    const registered = await api("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [BACK] }) });
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const ask = { responseType: "code", clientId, redirectUri: BACK, state: "kept", codeChallenge: challenge, codeChallengeMethod: "S256", scope: "read", resource: MCP };
    return api("/api/outside/answers", { method: "POST", headers: as(session), body: JSON.stringify({ ask, allow: true, as: account }) });
  }

  it("refuses, with 403 and nothing else, anyone's account but their own, and anything that isn't one", async () => {
    const { ada, bea, pat, quinn } = await world();
    const patsAgent = await accountOf(ada, pat, "Pat's agent");
    const quinnsAgent = await accountOf(ada, quinn, "Quinn's agent");
    const gone = await accountOf(ada, bea, "Bea's old agent");
    await workspaceSql("UPDATE users SET status = 1 WHERE id = ?", gone.id);
    const bot = "00000000-bot";
    await workspaceSql("INSERT INTO users (id, name, role, status, created_at, updated_at) VALUES (?, 'A bot', 2, 0, 'now', 'now')", bot);
    for (const [who, account, why] of [
      [pat, quinnsAgent.id, "another partner's account"],
      [pat, bea.user.id, "a plain person"],
      [pat, "00000000ember", "@ember"],
      [pat, bot, "a bot"],
      [bea, gone.id, "a deactivated account"],
      [bea, patsAgent.id, "someone else's account"],
    ] as const) {
      expect((await answerAs(who, account)).status, `connecting as ${why}`).toBe(403);
    }
    expect((await answerAs(pat, patsAgent.id)).status).toBe(200);
    expect((await answerAs(ada, patsAgent.id)).status).toBe(200);
  });

  it("ends an account's connections when its owner is removed, and lets the owner list and end them", async () => {
    const { ada, bea, pat } = await world();
    const account = await accountOf(ada, pat, "Pat's agent");
    const token = await connected(pat, account.id);
    expect((await called(token, "list_rooms")).isError).toBeFalsy();
    const listed = async (session: Session) => api(`/api/partner/accounts/${account.id}/connections`, { headers: as(session) });
    const { connections } = (await (await listed(pat)).json()) as { connections: Array<{ id: string }> };
    expect(connections).toHaveLength(1);
    expect((await listed(bea)).status, "someone else lists an account's connections").toBe(404);
    // Removing the owner ends what the account's apps can do.
    expect((await api(`/api/account/users/${pat.user.id}`, { method: "DELETE", headers: as(ada) })).status).toBe(200);
    const asked = await api("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(asked.status, "an account's app still answers once its owner is gone").toBe(401);
  });

  it("lets an owner end their account's connection", async () => {
    const { ada, pat } = await world();
    const account = await accountOf(ada, pat, "Pat's agent");
    const token = await connected(pat, account.id);
    const [{ id }] = ((await (await api(`/api/partner/accounts/${account.id}/connections`, { headers: as(pat) })).json()) as { connections: Array<{ id: string }> }).connections as [{ id: string }];
    expect((await api(`/api/partner/accounts/${account.id}/connections/${id}`, { method: "DELETE", headers: as(pat) })).status).toBe(200);
    const asked = await api("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    expect(asked.status).toBe(401);
  });
});
