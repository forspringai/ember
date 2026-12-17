import { env } from "cloudflare:workers";
import type { OutsideAnswered } from "@ember/protocol/outside";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toBase64url } from "../src/encoding";
import type { Env } from "../src/env";
import { objectKey } from "../src/files/blobs";
import { FILE_NOT_FOUND, MAX_FILE_BYTES, ONLY_IMAGES } from "../src/partner/read-file";
import { storedPng } from "./png-files";
import { as, caughtUp, closedRoom, joinMember, joinPartner, say, setUp } from "./partner-support";
import { api, connect, direct, freshDeploy, origin, recordedImage, roomSql, sendPart, startUpload, upload, type Session } from "./support";

// read_file, the tool that shows an AI app a picture a message shares (docs/forspring-layer.md): an image,
// as an MCP image block, through the wall read_thread has.

const BACK = "https://claude.example/api/mcp/auth_callback";
const MCP = `${origin}/mcp`;
const VERIFIER = "a-verifier-only-the-app-that-began-has-0123456789";
let challenge: string;
const files = (env as unknown as Env).FILES!;

type Block = { type: string; text?: string; data?: string; mimeType?: string };

const form = (fields: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

async function connected(session: Session, account?: string, withScopes: string[] = ["private"]): Promise<string> {
  const registered = await api("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [BACK] }) });
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const ask = { responseType: "code", clientId, redirectUri: BACK, state: "kept", codeChallenge: challenge, codeChallengeMethod: "S256", scope: "read write private", resource: MCP };
  const answered = await api("/api/outside/answers", { method: "POST", headers: as(session), body: JSON.stringify({ ask, allow: true, with: withScopes, ...(account && { as: account }) }) });
  expect(answered.status, await answered.clone().text()).toBe(200);
  const code = new URL(((await answered.json()) as OutsideAnswered).redirectTo).searchParams.get("code")!;
  const exchanged = await api("/oauth/token", form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: VERIFIER, redirect_uri: BACK, resource: MCP }));
  expect(exchanged.status, await exchanged.clone().text()).toBe(200);
  return ((await exchanged.json()) as { access_token: string }).access_token;
}

/** What the tool `name` answers the app that asks with `token`: its content blocks. */
async function called(token: string, name: string, given: Record<string, unknown> = {}): Promise<{ content: Block[]; isError?: boolean }> {
  const response = await api("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: given } }),
  });
  const text = await response.text();
  const sent = response.headers.get("Content-Type")?.includes("event-stream") ? (text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? "{}") : text;
  return (JSON.parse(sent) as { result: { content: Block[]; isError?: boolean } }).result;
}

const refusal = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const bytesOf = (data: string) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

beforeEach(async () => {
  await freshDeploy();
  challenge = toBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)))).replace(/=+$/, "");
});
afterEach(() => vi.restoreAllMocks());

async function world() {
  const ada = await setUp();
  expect((await api("/api/account/outside_ai", { method: "PUT", headers: as(ada), body: JSON.stringify({ on: true }) })).status).toBe(200);
  const bea = await joinMember("Bea Member");
  const [pat, quinn] = [await joinPartner(ada, "Pat Partner"), await joinPartner(ada, "Quinn Partner")];
  const alpha = await closedRoom("alpha", ada, ada, bea, pat);
  const beta = await closedRoom("beta", ada, bea, quinn);
  return { ada, bea, pat, quinn, alpha, beta };
}

const PNG = storedPng(8, 8);

/** An account of `owner`, put in `rooms`, where it reads as an agent does. */
async function accountOf(administrator: Session, owner: Session, name: string, ...rooms: Array<{ id: string }>): Promise<string> {
  const response = await api("/api/partner/accounts", { method: "POST", headers: as(administrator), body: JSON.stringify({ name, ownerId: owner.user.id }) });
  expect(response.status, await response.clone().text()).toBe(200);
  const id = ((await response.json()) as { account: { id: string } }).account.id;
  for (const { id: roomId } of rooms) {
    const added = await api(`/api/rooms/${roomId}/members`, { method: "PATCH", headers: as(administrator), body: JSON.stringify({ addedIds: [id], removedIds: [] }) });
    expect(added.status, await added.clone().text()).toBe(200);
  }
  return id;
}

describe("read_file", () => {
  it("answers a picture as an image block with its type and bytes, and the messages tell its type and size, with no address", async () => {
    const { ada, bea, alpha } = await world();
    const posted = await upload(bea, alpha.id, "moon.png", PNG, "image/png");
    await caughtUp(alpha.id);
    const token = await connected(ada);
    const answered = await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id });
    expect(answered.isError).toBeFalsy();
    expect(answered.content).toHaveLength(1);
    expect(answered.content[0]!.type).toBe("image");
    expect(answered.content[0]!.mimeType).toBe("image/png");
    expect(bytesOf(answered.content[0]!.data!)).toEqual(PNG);
    expect((await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id, name: "moon.png" })).content[0]!.type).toBe("image");

    const room = await called(token, "read_room", { room_id: alpha.id });
    const text = room.content[0]!.text!;
    const shown = (JSON.parse(text) as { messages: Array<Record<string, unknown>> }).messages.find(({ id }) => id === posted.id)!;
    expect(shown).toMatchObject({ file: "moon.png", file_type: "image/png", file_size: PNG.length });
    expect(text).not.toMatch(/\/files\/|\/previews\/|https?:/);
    expect(JSON.stringify(shown)).not.toContain(posted.attachment.url);
    const thread = JSON.parse((await called(token, "read_thread", { room_id: alpha.id, message_id: posted.id })).content[0]!.text!) as { message: Record<string, unknown> };
    expect(thread.message).toMatchObject({ file_type: "image/png", file_size: PNG.length });
  });

  it("gives search matches the type and size of a file, and reads a JPEG as one", async () => {
    const { ada, bea, alpha } = await world();
    const jpeg = recordedImage("moon-thumb.jpg");
    const posted = await upload(bea, alpha.id, "moon.jpg", jpeg, "image/jpeg");
    await caughtUp(alpha.id);
    const token = await connected(ada);
    const answered = await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id });
    expect(answered.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(bytesOf(answered.content[0]!.data!)).toEqual(jpeg);
    const searched = JSON.parse((await called(token, "search_messages", { words: "moon" })).content[0]!.text!) as { matches: Array<Record<string, unknown>> };
    for (const match of searched.matches) expect(match).toHaveProperty("file_type");
  });

  it("refuses what is no image, an svg, and a file whose bytes are not its type", async () => {
    const { ada, bea, alpha } = await world();
    const token = await connected(ada);
    const text = await upload(bea, alpha.id, "notes.txt", new TextEncoder().encode("hello"), "text/plain");
    expect(await called(token, "read_file", { room_id: text.roomId, message_id: text.id })).toEqual(refusal(ONLY_IMAGES));
    const svg = await upload(bea, alpha.id, "drawing.svg", new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg"/>`), "image/svg+xml");
    expect(await called(token, "read_file", { room_id: svg.roomId, message_id: svg.id })).toEqual(refusal(ONLY_IMAGES));
    // A picture's bytes replaced by others in R2: the type it says is not what is there.
    const posted = await upload(bea, alpha.id, "fake.png", PNG, "image/png");
    await files.put(objectKey(posted.attachment.id), new TextEncoder().encode("this is not a picture at all"), { httpMetadata: { contentType: "image/png" } });
    expect(await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id })).toEqual(refusal(ONLY_IMAGES));
    // A JPEG kept as a PNG.
    const jpeg = await upload(bea, alpha.id, "photo.png", PNG, "image/png");
    await files.put(objectKey(jpeg.attachment.id), recordedImage("moon-thumb.jpg"), { httpMetadata: { contentType: "image/png" } });
    expect(await called(token, "read_file", { room_id: jpeg.roomId, message_id: jpeg.id })).toEqual(refusal(ONLY_IMAGES));
  });

  it("refuses an image over the size cap, saying its size", async () => {
    const { ada, bea, alpha } = await world();
    const token = await connected(ada);
    const posted = await upload(bea, alpha.id, "big.png", PNG, "image/png");
    await roomSql(alpha.id, "UPDATE messages SET attachment = json_set(attachment, '$.byteSize', ?) WHERE id = ?", MAX_FILE_BYTES + 1, posted.id);
    const answered = await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id });
    expect(answered.isError).toBe(true);
    expect(answered.content[0]!.text).toContain(String(MAX_FILE_BYTES + 1));
    // An object larger than its record says is caught as it is read.
    const lying = await upload(bea, alpha.id, "lie.png", PNG, "image/png");
    await files.put(objectKey(lying.attachment.id), new Uint8Array(MAX_FILE_BYTES + 1), { httpMetadata: { contentType: "image/png" } });
    const lied = await called(token, "read_file", { room_id: lying.roomId, message_id: lying.id });
    expect(lied.isError).toBe(true);
    expect(lied.content[0]!.text).toContain(String(MAX_FILE_BYTES + 1));
  });

  it("answers one plain not-found for no message, no file, another name, a deleted message and a lost object", async () => {
    const { ada, bea, alpha } = await world();
    const token = await connected(ada);
    const plain = await say(bea, alpha.id, "no file here");
    const posted = await upload(bea, alpha.id, "moon.png", PNG, "image/png");
    expect(await called(token, "read_file", { room_id: alpha.id, message_id: "nonexistent" })).toEqual(refusal(FILE_NOT_FOUND));
    expect(await called(token, "read_file", { room_id: plain.roomId, message_id: plain.id })).toEqual(refusal(FILE_NOT_FOUND));
    expect(await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id, name: "other.png" })).toEqual(refusal(FILE_NOT_FOUND));
    await files.delete([objectKey(posted.attachment.id)]);
    expect(await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id })).toEqual(refusal(FILE_NOT_FOUND));
    const gone = await upload(bea, alpha.id, "gone.png", PNG, "image/png");
    const client = await connect(alpha.id, bea);
    client.send({ type: "message.delete", messageId: gone.id });
    await client.next("message.deleted");
    client.close();
    expect(await called(token, "read_file", { room_id: gone.roomId, message_id: gone.id })).toEqual(refusal(FILE_NOT_FOUND));
  });

  it("keeps a partner's agent to its own rooms: another partner's room's file is the same not-found as no file", async () => {
    const { ada, bea, pat, quinn, alpha, beta } = await world();
    const theirs = await upload(quinn, beta.id, "secret.png", PNG, "image/png");
    const ours = await upload(bea, alpha.id, "ours.png", PNG, "image/png");
    const account = await accountOf(ada, pat, "Pat's agent", alpha);
    for (const token of [await connected(pat), await connected(pat, account)]) {
      expect(await called(token, "read_file", { room_id: theirs.roomId, message_id: theirs.id })).toEqual(refusal(FILE_NOT_FOUND));
      expect(await called(token, "read_file", { room_id: alpha.id, message_id: "nonexistent" })).toEqual(refusal(FILE_NOT_FOUND));
      expect((await called(token, "read_file", { room_id: ours.roomId, message_id: ours.id })).content[0]!.type).toBe("image");
    }
    // An administrator's agent reads where it is.
    expect((await called(await connected(ada), "read_file", { room_id: ours.roomId, message_id: ours.id })).content[0]!.type).toBe("image");
  });

  it("stops reading the files of a room the agent is taken out of", async () => {
    const { ada, bea, pat, alpha } = await world();
    const posted = await upload(bea, alpha.id, "ours.png", PNG, "image/png");
    const agentId = await accountOf(ada, pat, "Pat's agent", alpha);
    const token = await connected(pat, agentId);
    expect((await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id })).content[0]!.type).toBe("image");
    const removed = await api(`/api/rooms/${alpha.id}/members`, { method: "PATCH", headers: as(ada), body: JSON.stringify({ addedIds: [], removedIds: [agentId] }) });
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await called(token, "read_file", { room_id: posted.roomId, message_id: posted.id })).toEqual(refusal(FILE_NOT_FOUND));
  });

  it("tells a file's type only as one of the four image types or 'other', never the uploader's own string", async () => {
    const { ada, bea, alpha } = await world();
    const odd = await upload(bea, alpha.id, "odd.bin", new TextEncoder().encode("x"), "application/x-evil; charset=<script>");
    const token = await connected(ada);
    const room = JSON.parse((await called(token, "read_room", { room_id: alpha.id })).content[0]!.text!) as { messages: Array<Record<string, unknown>> };
    expect(room.messages.find(({ id }) => id === odd.id)).toMatchObject({ file_type: "other" });
  });

  it("reads an image just under the cap, whole, on every backend", async () => {
    const { ada, bea, alpha } = await world();
    const big = new Uint8Array(MAX_FILE_BYTES - 16);
    big.set(PNG);
    const posted = await upload(bea, alpha.id, "big.png", big, "image/png");
    const answered = await called(await connected(ada), "read_file", { room_id: alpha.id, message_id: posted.id });
    expect(answered.isError, answered.content[0]?.text).toBeFalsy();
    expect(answered.content[0]!.mimeType).toBe("image/png");
    expect(bytesOf(answered.content[0]!.data!)).toEqual(big);
  });

  it("does not reach a private room without the private scope, a DM the agent is not in, or a reply in a foreign thread", async () => {
    const { ada, bea, pat, quinn, alpha, beta } = await world();
    const posted = await upload(bea, alpha.id, "ours.png", PNG, "image/png");
    expect((await called(await connected(ada, undefined, []), "read_file", { room_id: alpha.id, message_id: posted.id })).content[0]).toEqual({ type: "text", text: FILE_NOT_FOUND });
    const dm = await direct(ada, bea);
    const inDm = await upload(bea, dm.id, "dm.png", PNG, "image/png");
    expect(await called(await connected(pat), "read_file", { room_id: dm.id, message_id: inDm.id })).toEqual(refusal(FILE_NOT_FOUND));
    expect((await called(await connected(ada), "read_file", { room_id: dm.id, message_id: inDm.id })).content[0]!.type).toBe("image");
    const parent = await say(quinn, beta.id, "a thread");
    const started = await startUpload(quinn, beta.id, { name: "reply.png", type: "image/png", size: PNG.length, clientMessageId: crypto.randomUUID(), parentId: parent.id });
    expect(started.status).toBe(201);
    const { id } = (await started.json()) as { id: string };
    const sent = await sendPart(quinn, beta.id, id, 1, PNG);
    expect(sent.status, await sent.clone().text()).toBe(201);
    const reply = (await sent.json()) as { id: string; roomId: string };
    const token = await connected(pat);
    expect(await called(token, "read_file", { room_id: beta.id, message_id: reply.id })).toEqual(refusal(FILE_NOT_FOUND));
    expect(await called(token, "read_file", { room_id: alpha.id, message_id: reply.id })).toEqual(refusal(FILE_NOT_FOUND));
    expect((await called(await connected(quinn), "read_file", { room_id: beta.id, message_id: reply.id })).content[0]!.type).toBe("image");
  });

  it("the hook: registerTools lists read_file with its description, and instructions name it", async () => {
    const { ada } = await world();
    const token = await connected(ada);
    const listed = await api("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    const body = await listed.text();
    expect(body, "UPSTREAM SYNC: the hook \"registerReadFile\" in apps/worker/src/outside/tools.ts no longer registers read_file. See docs/forspring-layer.md.").toContain('"read_file"');
  });
});
