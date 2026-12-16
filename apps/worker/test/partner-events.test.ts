import { runInDurableObject } from "cloudflare:test";
import type { Workspace } from "../src/workspace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { membershipPolicy, setEventPolicy } from "../src/partner/events/policy";
import { agentWithApp, connectApp, joinAs, mention, openStream, ownedAccount, rpc, setUpAda, standInForTheInternet, type App } from "./partner-events-support";
import { api, connect, createRoom, direct, freshDeploy, post, workspaceSql, workspaceStub, type Session } from "./support";

// MCP Events as an AI app asks for them: events/list, events/poll and events/stream, and the wall, which
// has an app told only of rooms its person is in and its connection reaches, as each event is read.

let ada: Session;
let grace: Session;
let alan: Session;
let graceApp: App;
let alanApp: App;

beforeEach(async () => {
  await freshDeploy();
  standInForTheInternet();
  ada = await setUpAda();
  // Grace and Alan are agents that belong to Ada, which Ada writes to.
  ({ agent: grace, app: graceApp } = await agentWithApp(ada, ada, "Grace Hopper"));
  ({ agent: alan, app: alanApp } = await agentWithApp(ada, ada, "Alan Turing"));
});

afterEach(() => {
  setEventPolicy();
  vi.restoreAllMocks();
});

/** Ada writes `body` in `room`. */
async function adaWrites(room: string, body: string) {
  const client = await connect(room, ada);
  const message = await post(client, body);
  client.close();
  return message;
}

/** What `app` polls for `name` after `cursor`, once at least `count` events have come. */
async function polled(app: App, name: string, cursor: string | null, count = 1, args: Record<string, unknown> = {}) {
  let answer: Awaited<ReturnType<typeof rpc>> = { status: 0 };
  await vi.waitFor(async () => {
    answer = await rpc(app.token, "events/poll", { name, arguments: args, cursor });
    expect(answer.result?.events.length).toBeGreaterThanOrEqual(count);
  });
  return answer.result as { events: Array<{ eventId: string; name: string; data: any; cursor: string }>; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
}

const start = async (app: App, name: string, args: Record<string, unknown> = {}) => (await rpc(app.token, "events/poll", { name, arguments: args, cursor: null })).result!.cursor as string;

describe("events/list", () => {
  it("offers the four events, each by poll, push and webhook, and the pair argument of the Agents tab's", async () => {
    const { status, result } = await rpc(graceApp.token, "events/list");
    expect(status).toBe(200);
    expect(result.resultType).toBe("complete");
    expect(result.events.map((event: { name: string }) => event.name)).toEqual(["message.mentioned", "agents.message", "task.handoff", "message.direct"]);
    for (const event of result.events) expect(event.delivery).toEqual(["poll", "push", "webhook"]);
    const agents = result.events.find((event: { name: string }) => event.name === "agents.message");
    expect(agents.inputSchema.required).toEqual(["pair"]);
    expect(agents.payloadSchema.properties).toHaveProperty("preview");
  });

  it("is advertised as the extension io.modelcontextprotocol/events when the app connects", async () => {
    const { result } = await rpc(graceApp.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(result.capabilities.extensions).toEqual({ "io.modelcontextprotocol/events": {} });
  });

  it("is advertised on server/discover of protocol revision 2026-07-28 too", async () => {
    const { status, result } = await rpc(graceApp.token, "server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } } }, "2026-07-28");
    expect(status).toBe(200);
    expect(result.capabilities.extensions).toEqual({ "io.modelcontextprotocol/events": {} });
  });

  it("is for connected apps alone", async () => {
    expect((await rpc(null, "events/list")).status).toBe(401);
    expect((await rpc("not-a-token", "events/poll", { name: "message.direct", cursor: null })).status).toBe(401);
  });
});

describe("events/poll", () => {
  it("starts from now with a null cursor, then tells of what came with a minimal payload, once", async () => {
    const room = await direct(ada, grace);
    await adaWrites(room.id, "Before");
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    const cursor = await start(graceApp, "message.direct");
    const message = await adaWrites(room.id, "Can you   send   Grace the numbers? ".padEnd(300, "x"));

    const { events, cursor: after, truncated, hasMore, nextPollMs } = await polled(graceApp, "message.direct", cursor);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: "message.direct", eventId: expect.stringMatching(/^evt_/), cursor: after });
    expect(events[0]!.data).toEqual({
      room: { id: room.id, name: null },
      thread: null,
      sender: { id: ada.user.id, name: "Ada Lovelace" },
      messageId: message.id,
      preview: expect.stringMatching(/^Can you send Grace the numbers\? x+…$/),
      fromOwner: true,
      senderIsPartner: false,
    });
    expect(events[0]!.data.preview.length).toBeLessThanOrEqual(140);
    expect([truncated, hasMore, nextPollMs]).toEqual([false, false, 1000]);
    // Once: from the cursor it gave, nothing more, and .
    expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: after })).result.events).toEqual([]);
  });

  it("tells a person who is mentioned, and nobody else in the room", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id, alan.user.id], as: ada });
    const [graceCursor, alanCursor] = [await start(graceApp, "message.mentioned"), await start(alanApp, "message.mentioned")];
    const message = await adaWrites(room.id, `${mention(grace.user)} what do you think? ${mention(ada.user)}`);
    const { events } = await polled(graceApp, "message.mentioned", graceCursor);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ room: { id: room.id, name: "Leads" }, messageId: message.id, sender: { name: "Ada Lovelace" } });
    expect((await rpc(alanApp.token, "events/poll", { name: "message.mentioned", cursor: alanCursor })).result.events).toEqual([]);
    // Not by another event's name.
    expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: graceCursor })).result.events).toEqual([]);
  });

  it("tells of a thread reply with the thread it is in, and pages with maxEvents and hasMore", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const cursor = await start(graceApp, "message.mentioned");
    const first = await adaWrites(room.id, `${mention(grace.user)} one`);
    const client = await connect(room.id, ada);
    client.send({ type: "message.create", clientMessageId: crypto.randomUUID(), body: `${mention(grace.user)} two`, parentId: first.id, alsoSend: false });
    await client.next("message.created");
    client.close();
    await adaWrites(room.id, `${mention(grace.user)} three`);
    await polled(graceApp, "message.mentioned", cursor, 3);

    const page = (await rpc(graceApp.token, "events/poll", { name: "message.mentioned", cursor, maxEvents: 2 })).result;
    expect(page.events.map((event: { data: { preview: string } }) => event.data.preview)).toEqual(["@Grace Hopper one", "@Grace Hopper two"]);
    expect(page.hasMore).toBe(true);
    expect(page.nextPollMs).toBe(0);
    expect(page.events[1].data.thread).toBe(first.id);
    const rest = (await rpc(graceApp.token, "events/poll", { name: "message.mentioned", cursor: page.cursor, maxEvents: 2 })).result;
    expect(rest.events.map((event: { data: { preview: string } }) => event.data.preview)).toEqual(["@Grace Hopper three"]);
    expect(rest.hasMore).toBe(false);
  });

  it("refuses what it does not know: an event, a cursor, arguments", async () => {
    expect((await rpc(graceApp.token, "events/poll", { name: "no.such", cursor: null })).error).toMatchObject({ code: -32023, data: { kind: "event" } });
    expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: "elsewhere" })).error?.code).toBe(-32602);
    expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: null, arguments: { room: "x" } })).error?.code).toBe(-32602);
    expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: null, maxEvents: 0 })).error?.code).toBe(-32602);
    expect((await rpc(graceApp.token, "events/poll", { name: "agents.message", cursor: null })).error?.code).toBe(-32602);
    expect((await rpc(graceApp.token, "events/nope")).error?.code).toBe(-32601);
  });

  it("is told it was truncated when its cursor is older than what is kept", async () => {
    const room = await direct(ada, grace);
    const cursor = await start(graceApp, "message.direct");
    await adaWrites(room.id, "one");
    await polled(graceApp, "message.direct", cursor);
    await workspaceSql("UPDATE partner_event_counters SET floor = 999");
    const answer = (await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor })).result;
    expect(answer).toMatchObject({ truncated: true, events: [] });
  });
});

describe("the wall", () => {
  it("never tells a person of a DM that is not theirs", async () => {
    const room = await direct(ada, grace);
    const cursors = await Promise.all([start(alanApp, "message.direct"), start(alanApp, "message.mentioned")]);
    await adaWrites(room.id, `${mention(alan.user)} a secret`);
        const [direct$, mentioned] = await Promise.all([rpc(alanApp.token, "events/poll", { name: "message.direct", cursor: cursors[0] }), rpc(alanApp.token, "events/poll", { name: "message.mentioned", cursor: cursors[1] })]);
    expect(direct$.result.events).toEqual([]);
    expect(mentioned.result.events).toEqual([]);
  });

  it("checks the room again as an event is read: someone taken out of it is told of nothing there, though it was kept", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const cursor = await start(graceApp, "message.mentioned");
    await adaWrites(room.id, `${mention(grace.user)} before you go`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events WHERE recipient_id = ?", grace.user.id)).toEqual([{ n: 1 }]));
    expect((await api(`/api/rooms/${room.id}/members`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ removedIds: [grace.user.id] }) })).status).toBe(200);
    const answer = (await rpc(graceApp.token, "events/poll", { name: "message.mentioned", cursor })).result;
    expect(answer.events).toEqual([]);
  });

  it("keeps a connection that did not get the private scope from DMs and private rooms, which it reaches no other way", async () => {
    const reader = await connectApp(ada, "read", grace.user.id);
    const room = await direct(ada, grace);
    const closed = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const open = await createRoom("Open", { as: ada });
    const cursor = await start(reader, "message.mentioned");
    const direct$ = await start(reader, "message.direct");
    await adaWrites(room.id, "a DM");
    await adaWrites(closed.id, `${mention(grace.user)} in private`);
    await adaWrites(open.id, `${mention(grace.user)} in the open`);
    await polled(graceApp, "message.mentioned", "c0", 2);
    const answer = (await rpc(reader.token, "events/poll", { name: "message.mentioned", cursor })).result;
    expect(answer.events.map((event: { data: { room: { name: string } } }) => event.data.room.name)).toEqual(["Open"]);
    expect((await rpc(reader.token, "events/poll", { name: "message.direct", cursor: direct$ })).result.events).toEqual([]);
  });

  it("lets an app follow the Agents tab of a pair only if it is in the pair's room, and is told what happens there", async () => {
    const agents = await createRoom("Pair · agents", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const elsewhere = await createRoom("Other · agents", { closedTo: [ada.user.id, alan.user.id], as: ada });
    // What the paired rooms will decide: which room is an Agents tab, and that everyone in it hears each message.
    setEventPolicy((db) => {
      const base = membershipPolicy(db);
      return {
        ...base,
        agentsPairOf: async (roomId) => ([agents.id, elsewhere.id].includes(roomId) ? roomId : null),
        eventRecipients: async (message, type) =>
          type === "agents.message" ? (await db.all<{ user_id: string }>("SELECT user_id FROM memberships WHERE room_id = ?", message.roomId)).map((row) => row.user_id) : base.eventRecipients(message, type),
      };
    });
    expect((await rpc(graceApp.token, "events/poll", { name: "agents.message", arguments: { pair: elsewhere.id }, cursor: null })).error).toMatchObject({ code: -32024 });
    expect((await rpc(graceApp.token, "events/poll", { name: "agents.message", arguments: { pair: "no-such-room" }, cursor: null })).error?.code).toBe(-32024);
    const cursor = await start(graceApp, "agents.message", { pair: agents.id });
    await adaWrites(elsewhere.id, "not for Grace");
    await adaWrites(agents.id, "for the agents");
    const { events } = await polled(graceApp, "agents.message", cursor, 1, { pair: agents.id });
    expect(events.map((event) => [event.data.preview, event.data.pair])).toEqual([["for the agents", agents.id]]);
  });
});

describe("events/stream", () => {
  it("opens with the cursor, sends each event as it comes, and a heartbeat when it is quiet", async () => {
    const room = await direct(ada, grace);
    const stream = await openStream(graceApp.token, { name: "message.direct", arguments: {}, cursor: null, heartbeatMs: 300 });
    expect(stream.response.headers.get("Content-Type")).toContain("text/event-stream");
    const active = await stream.next();
    expect(active).toMatchObject({ method: "notifications/events/active", params: { heartbeatMs: 2000, truncated: false, _meta: { "io.modelcontextprotocol/subscriptionId": 7 } } });
    expect((await stream.next()).method).toBe("notifications/events/heartbeat");
    const message = await adaWrites(room.id, "live");
    let event = await stream.next();
    if (event.method === "notifications/events/heartbeat") event = await stream.next();
    expect(event).toMatchObject({ method: "notifications/events/event", params: { name: "message.direct", data: { messageId: message.id, preview: "live" } } });
    await stream.close();
  });

  it("refuses a stream the app may not have, without opening one", async () => {
    const response = await api("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${graceApp.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "events/stream", params: { name: "agents.message", arguments: { pair: "nobody-here" }, cursor: null } }),
    });
    expect(response.headers.get("Content-Type")).toContain("json");
    expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32024);
  });

  it("tells nothing of a room once its app is out of it, and ends when its connection does", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const stream = await openStream(graceApp.token, { name: "message.mentioned", arguments: {}, cursor: null, heartbeatMs: 300 });
    await stream.next();
    await api(`/api/rooms/${room.id}/members`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ removedIds: [grace.user.id] }) });
    await adaWrites(room.id, `${mention(grace.user)} you are gone`);
    for (let n = 0; n < 2; n++) expect((await stream.next()).method).toBe("notifications/events/heartbeat");
    await workspaceSql("DELETE FROM outside_connections WHERE id = ?", graceApp.connectionId);
    let frame = await stream.next();
    while (frame.method === "notifications/events/heartbeat") frame = await stream.next();
    expect(frame).toMatchObject({ method: "notifications/events/terminated", params: { error: { code: -32024 } } });
    await stream.close();
  });
});

describe("what it keeps", () => {
  it("keeps something only for agents with an app connected", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const stranger = await ownedAccount(ada, ada, "No App");
    await api(`/api/rooms/${room.id}/members`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ addedIds: [stranger.user.id] }) });
    await adaWrites(room.id, `${mention(stranger.user)} ${mention(grace.user)} hi`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT recipient_id FROM partner_events")).toEqual([{ recipient_id: grace.user.id }]));
  });

  it("keeps an event once, though the Workspace is told of its room's events again", async () => {
    const room = await direct(ada, grace);
    await adaWrites(room.id, "once");
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    const [{ message_id: messageId }] = (await workspaceSql("SELECT message_id FROM partner_events")) as [{ message_id: string }];
    await expect(
      workspaceSql(`INSERT INTO partner_events (rseq, event_id, recipient_id, name, room_id, message_id, sender_id, created_at) VALUES (9, 'evt_b', ?, 'message.direct', ?, ?, 'x', 'now')`, grace.user.id, room.id, messageId),
    ).rejects.toThrow();
  });

  it("keeps no words: not the message, nor its sender's name, nor the room's", async () => {
    const room = await createRoom("Secret plans", { closedTo: [ada.user.id, grace.user.id], as: ada });
    await adaWrites(room.id, `${mention(grace.user)} the launch code is 12345`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    expect(JSON.stringify(await workspaceSql("SELECT * FROM partner_events"))).not.toMatch(/12345|launch|Secret plans|Ada Lovelace/);
  });
});

describe("who an agent hears of (the default policy)", () => {
  it("tells an agent only of what its owner writes: not what someone else writes, nor what a person with no owner is told", async () => {
    const bea = await joinAs("Bea Member");
    const room = await createRoom("Leads", { closedTo: [ada.user.id, bea.user.id, grace.user.id], as: ada });
    const dm = await direct(bea, grace);
    const [mentioned, direct$] = [await start(graceApp, "message.mentioned"), await start(graceApp, "message.direct")];
    const client = await connect(room.id, bea);
    await post(client, `${mention(grace.user)} from Bea, who is not its owner`);
    client.close();
    const chat = await connect(dm.id, bea);
    await post(chat, "a DM from Bea");
    chat.close();
    await adaWrites(room.id, `${mention(grace.user)} from its owner`);
    const { events } = await polled(graceApp, "message.mentioned", mentioned);
    expect(events.map((event) => event.data.preview)).toEqual(["@Grace Hopper from its owner"]);
    expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: direct$ })).result.events).toEqual([]);
    // task.handoff and agents.message are the paired rooms' to decide: nothing by default.
    for (const name of ["task.handoff"]) expect((await rpc(graceApp.token, "events/poll", { name, cursor: "c0" })).result.events).toEqual([]);
  });

  it("holds even when a replacement policy hands an agent a room it is not a member of", async () => {
    const outside = await createRoom("Not for Grace", { closedTo: [ada.user.id], as: ada });
    const cursor = await start(graceApp, "message.mentioned");
    setEventPolicy((db) => ({ ...membershipPolicy(db), eventRecipients: async (_message, type) => (type === "message.mentioned" ? [grace.user.id] : []), canSeeRoom: async () => true }));
    await adaWrites(outside.id, `${mention(grace.user)} not a member`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 0 }]);
    // And one kept before, for a room it was in, is not told once it is out of it, whatever the policy says.
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    await adaWrites(room.id, `${mention(grace.user)} inside`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    await api(`/api/rooms/${room.id}/members`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ removedIds: [grace.user.id] }) });
    expect((await rpc(graceApp.token, "events/poll", { name: "message.mentioned", cursor })).result.events).toEqual([]);
  });
});

describe("what an app may ask", () => {
  it("needs the read scope for every events method", async () => {
    await workspaceSql("UPDATE outside_connections SET scope = 'write' WHERE id = ?", graceApp.connectionId);
    for (const [method, params] of [
      ["events/list", {}],
      ["events/poll", { name: "message.direct", cursor: null }],
      ["events/subscribe", { name: "message.direct", cursor: null, delivery: { mode: "webhook", url: "https://hooks.example/x", secret: "whsec_" + btoa("s".repeat(32)) } }],
      ["events/unsubscribe", { name: "message.direct", delivery: { url: "https://hooks.example/x" } }],
    ] as const) {
      expect((await rpc(graceApp.token, method, params)).error, method).toMatchObject({ code: -32024, data: { reason: "read_scope" } });
    }
    const response = await api("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${graceApp.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "events/stream", params: { name: "message.direct", cursor: null } }),
    });
    expect(response.headers.get("Content-Type")).toContain("json");
    expect(((await response.json()) as { error: { code: number } }).error.code).toBe(-32024);
  });

  it("limits requests per connection", async () => {
    let last;
    for (let n = 0; n < 125; n++) last = await rpc(graceApp.token, "events/list");
    expect(last!.error?.code).toBe(-32025);
    // Another connection is not held up by it.
    expect((await rpc(alanApp.token, "events/list")).error).toBeUndefined();
  });

  it("allows only a few streams at once for a connection", async () => {
    const open = [];
    for (let n = 0; n < 3; n++) {
      const stream = await openStream(graceApp.token, { name: "message.direct", cursor: null });
      expect((await stream.next()).method).toBe("notifications/events/active");
      open.push(stream);
    }
    const refused = await api("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${graceApp.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "events/stream", params: { name: "message.direct", cursor: null } }),
    });
    expect(((await refused.json()) as { error: { code: number } }).error.code).toBe(-32025);
    for (const stream of open.slice(1)) await stream.close();
  });

  it("frees a stream's place when it is closed, which the stream does as it ends, and lets it lapse if it never does", async () => {
    const principal = { userId: grace.user.id, connectionId: graceApp.connectionId, scopes: ["read", "private"] };
    const ask = (method: string, params: Record<string, unknown>) => runInDurableObject(workspaceStub(), (workspace: Workspace) => workspace.partnerEvents(principal, method, params));
    const leases: number[] = [];
    for (let n = 0; n < 3; n++) leases.push(((await ask("events/stream/open", { name: "message.direct", cursor: null })) as { result: { lease: number } }).result.lease);
    expect(await ask("events/stream/open", { name: "message.direct", cursor: null })).toMatchObject({ error: { code: -32025 } });
    await ask("events/stream/close", { lease: leases[0] });
    expect(await ask("events/stream/open", { name: "message.direct", cursor: null })).toMatchObject({ result: { name: "message.direct" } });
    // Closing one that is not there changes nothing, and another connection has places of its own.
    await ask("events/stream/close", { lease: 1 });
    expect(await ask("events/stream/open", { name: "message.direct", cursor: null })).toMatchObject({ error: { code: -32025 } });
    const other = { userId: alan.user.id, connectionId: alanApp.connectionId, scopes: ["read", "private"] };
    expect(await runInDurableObject(workspaceStub(), (workspace: Workspace) => workspace.partnerEvents(other, "events/stream/open", { name: "message.direct", cursor: null }))).toMatchObject({ result: {} });
  });

  it("gives a stream no heartbeat faster than every two seconds", async () => {
    const stream = await openStream(graceApp.token, { name: "message.direct", arguments: {}, cursor: null, heartbeatMs: 10 });
    expect((await stream.next()).params.heartbeatMs).toBe(2000);
    await stream.close();
  });
});

describe("cursors", () => {
  it("say nothing of other people's events: each is numbered in its recipient's own count", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id, alan.user.id], as: ada });
    for (let n = 0; n < 5; n++) await adaWrites(room.id, `${mention(alan.user)} ${n}`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 5 }]));
    // Grace has had none, so from now is the start of her own count, whatever Alan has had.
    expect(await start(graceApp, "message.mentioned")).toBe("c0");
    expect(await start(alanApp, "message.mentioned")).toBe("c5");
    const [{ n }] = (await workspaceSql("SELECT count(*) AS n FROM partner_events WHERE recipient_id = ? AND rseq = 1", alan.user.id)) as [{ n: number }];
    expect(n).toBe(1);
  });
});

describe("what an event says", () => {
  it("is read from the room as it is served: an edit shows as it is now, a deleted message is not told of", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    const cursor = await start(graceApp, "message.mentioned");
    const client = await connect(room.id, ada);
    const message = await post(client, `${mention(grace.user)} first draft`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    client.send({ type: "message.update", messageId: message.id, body: `${mention(grace.user)} corrected` });
    await vi.waitFor(async () => expect((await rpc(graceApp.token, "events/poll", { name: "message.mentioned", cursor })).result.events[0]?.data.preview).toBe("@Grace Hopper corrected"));
    const second = await post(client, `${mention(grace.user)} to be deleted`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 2 }]));
    client.send({ type: "message.delete", messageId: second.id });
    await vi.waitFor(async () => expect((await rpc(graceApp.token, "events/poll", { name: "message.mentioned", cursor })).result.events.map((e: any) => e.data.messageId)).toEqual([message.id]));
    client.close();
  });
});
