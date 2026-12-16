import type { Me, NewWorkspace } from "@ember/protocol";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { expect, vi } from "vitest";
import { toBase64url } from "../src/encoding";
import { origin, api, cookieOf, shown, workspaceSql, type Session } from "./support";

// What the MCP Events tests share: people who each have an AI app connected (as the tests are that app),
// requests to /mcp, and a stand-in for the Internet that serves DNS answers and the webhook receivers.

export const MCP = `${origin}/mcp`;
const BACK = "https://claude.example/api/mcp/auth_callback";
const VERIFIER = "a-verifier-only-the-app-that-began-has-0123456789";

export const admin = { name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" };

export const mention = (person: { id: string }) => `<action-text-attachment sgid="${mentionSgid(person.id)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;

/** Sets Ember up with Ada as its administrator, with AI apps allowed. */
export async function setUpAda(): Promise<Session> {
  const response = await api("/api/first_run", { method: "POST", body: JSON.stringify(admin) });
  expect(response.status).toBe(201);
  const session = { user: shown(((await response.json()) as NewWorkspace).user), cookie: cookieOf(response) };
  expect((await api("/api/account/outside_ai", { method: "PUT", headers: { Cookie: session.cookie }, body: JSON.stringify({ on: true }) })).status).toBe(200);
  return session;
}

let joined = 0;

/** Someone joins with the join link, signed in. */
export async function joinAs(name: string): Promise<Session> {
  const [{ join_code: joinCode }] = (await workspaceSql("SELECT join_code FROM accounts")) as [{ join_code: string }];
  const person = { name, emailAddress: `person${++joined}@example.com`, password: "a long enough password" };
  const response = await api(`/api/join/${joinCode}`, { method: "POST", body: JSON.stringify(person) });
  expect(response.status, await response.clone().text()).toBe(201);
  const session = { user: shown(((await response.json()) as { user: Me }).user), cookie: cookieOf(response) };
  await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM pending_join_lines")).toEqual([{ n: 0 }]), { timeout: 5_000 });
  return session;
}

/** An agent: an account that belongs to `owner`, made by `administrator`, which an app connects as. */
export async function ownedAccount(administrator: Session, owner: Session, name: string): Promise<Session> {
  const response = await api("/api/partner/accounts", { method: "POST", headers: { Cookie: administrator.cookie }, body: JSON.stringify({ name, ownerId: owner.user.id }) });
  expect(response.status, await response.clone().text()).toBe(200);
  const { account } = (await response.json()) as { account: { id: string; name: string } };
  return { user: { id: account.id, name: account.name } as Session["user"], cookie: "" };
}

/** An agent of `owner`, with an app connected as it. */
export async function agentWithApp(administrator: Session, owner: Session, name: string, scope = "read private"): Promise<{ agent: Session; app: App }> {
  const agent = await ownedAccount(administrator, owner, name);
  return { agent, app: await connectApp(owner, scope, agent.user.id) };
}

export interface App {
  session: Session;
  token: string;
  connectionId: string;
}

/** Connects an AI app as `session` with `scope`, which the person allows, and answers its access token. */
export async function connectApp(session: Session, scope = "read private", account?: string): Promise<App> {
  const challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).replace(/=+$/, "");
  const registered = await api("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [BACK] }) });
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const ask = { responseType: "code", clientId, redirectUri: BACK, state: "s", codeChallenge: challenge, codeChallengeMethod: "S256", scope, resource: MCP };
  const answered = await api("/api/outside/answers", { method: "POST", headers: { Cookie: session.cookie }, body: JSON.stringify({ ask, allow: true, with: scope.split(" ").includes("private") ? ["private"] : [], ...(account && { as: account }) }) });
  expect(answered.status, await answered.clone().text()).toBe(200);
  const code = new URL(((await answered.json()) as { redirectTo: string }).redirectTo).searchParams.get("code")!;
  const exchanged = await api("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: BACK, resource: MCP }).toString(),
  });
  expect(exchanged.status, await exchanged.clone().text()).toBe(200);
  const { access_token: token } = (await exchanged.json()) as { access_token: string };
  // An app that wants events asks what there are, which is when they start being kept for it.
  expect((await rpc(token, "events/list")).error).toBeUndefined();
  const [{ id }] = (await workspaceSql("SELECT id FROM outside_connections WHERE user_id = ? ORDER BY created_at DESC", account ?? session.user.id)) as [{ id: string }];
  return { session, token, connectionId: id };
}

export interface Answered {
  status: number;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

const headersOf = (token: string | null, version = "2025-06-18") => ({
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": version,
  ...(token !== null && { Authorization: `Bearer ${token}` }),
});

/** What /mcp answers the app's JSON-RPC `method`. */
export async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}, version?: string): Promise<Answered> {
  const modern = version !== undefined && version >= "2026";
  const response = await api("/mcp", {
    method: "POST",
    headers: { ...headersOf(token, version), ...(modern && { "Mcp-Method": method }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  const sent = response.headers.get("Content-Type")?.includes("event-stream") ? (text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? "{}") : text;
  const body = (text === "" ? {} : JSON.parse(sent)) as Pick<Answered, "result" | "error">;
  return { status: response.status, ...body };
}

/** Opens events/stream and answers the frames as they come. */
export async function openStream(token: string, params: Record<string, unknown>) {
  const response = await api("/mcp", { method: "POST", headers: headersOf(token), body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "events/stream", params }) });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: any[] = [];
  const next = async (within = 5_000): Promise<any> => {
    const deadline = Date.now() + within;
    while (frames.length === 0) {
      if (Date.now() > deadline) throw new Error("no frame in time");
      const timed = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(deadline - Date.now(), 1)))]);
      if (timed === null) throw new Error("no frame in time");
      if (timed.done) return null;
      buffer += decoder.decode(timed.value, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const data = buffer.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
        buffer = buffer.slice(end + 2);
        if (data) frames.push(JSON.parse(data.slice(6)));
      }
    }
    return frames.shift();
  };
  return { response, next, close: () => reader.cancel() };
}

/** The Internet the Worker sees: DNS answers by name, and what each webhook receiver does with a request. */
export interface Internet {
  addresses: Record<string, string[]>;
  receivers: Record<string, (request: Request, body: string) => Response | Promise<Response>>;
  seen: Array<{ host: string; headers: Headers; body: string }>;
}

export function standInForTheInternet(): Internet {
  const internet: Internet = { addresses: {}, receivers: {}, seen: [] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const found = url.searchParams.get("type") === "A" ? (internet.addresses[url.searchParams.get("name")!] ?? []) : [];
      return Response.json({ Status: found.length === 0 ? 3 : 0, Answer: found.map((data) => ({ type: 1, data })) });
    }
    const receiver = internet.receivers[url.hostname];
    if (!receiver) return new Response("Not found", { status: 404 });
    const body = await request.text();
    internet.seen.push({ host: url.hostname, headers: request.headers, body });
    return receiver(request, body);
  });
  return internet;
}

/** A webhook secret as a client makes one. */
export const newSecret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
