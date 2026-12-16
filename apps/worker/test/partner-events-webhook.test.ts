import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ATTEMPTS } from "../src/partner/events/events";
import { membershipPolicy, setEventPolicy } from "../src/partner/events/policy";
import { signWebhook, verifyWebhook } from "../src/partner/events/webhook-signing";
import { api, connect, createRoom, direct, freshDeploy, post, roomSql, workspaceSql, workspaceStub, type Session } from "./support";
import { agentWithApp, joinAs, mention, newSecret, ownedAccount, openStream, rpc, setUpAda, standInForTheInternet, connectApp, type App, type Internet } from "./partner-events-support";

// MCP Events by webhook: the handshake, Standard Webhooks signing, the address checks, retries, time to
// live, and the wall, which is checked again as each event is delivered.

const HOOK = "https://hooks.example/ember";
let internet: Internet;
let ada: Session;
let grace: Session;
let graceApp: App;
let secret: string;
let received: Array<{ headers: Headers; body: any; raw: string }>;
let answer: (body: any, request: Request) => Response | Promise<Response>;

const echoing = (body: any) => (body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response("ok"));

beforeEach(async () => {
  await freshDeploy();
  internet = standInForTheInternet();
  internet.addresses = { "hooks.example": ["93.184.216.34"], "other.example": ["93.184.216.35"], "inside.example": ["10.0.0.5"], "meta.example": ["169.254.169.254"], "mixed.example": ["93.184.216.36", "192.168.1.1"] };
  received = [];
  answer = echoing;
  const receiver = (request: Request, raw: string) => {
    const body = JSON.parse(raw);
    received.push({ headers: request.headers, body, raw });
    return answer(body, request);
  };
  for (const host of ["hooks.example", "other.example"]) internet.receivers[host] = receiver;
  ada = await setUpAda();
  // Grace is an agent that belongs to Ada, which Ada writes to.
  ({ agent: grace, app: graceApp } = await agentWithApp(ada, ada, "Grace Hopper"));
  secret = newSecret();
});

afterEach(() => {
  setEventPolicy();
  vi.restoreAllMocks();
});

const subscribe = (params: Record<string, unknown> = {}, app = graceApp, url = HOOK) =>
  rpc(app.token, "events/subscribe", { name: "message.direct", arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null, ...params });

const kick = () => runInDurableObject(workspaceStub(), (workspace: { alarm(): Promise<void> }) => workspace.alarm());
const subs = () => workspaceSql("SELECT * FROM partner_event_subscriptions") as Promise<Array<Record<string, any>>>;
const events = () => received.filter((hit) => hit.body.type === undefined);

async function adaWrites(room: string, body: string) {
  const client = await connect(room, ada);
  const message = await post(client, body);
  client.close();
  return message;
}

/** Waits until the receiver has had `count` deliveries that aren't control envelopes. */
const delivered = (count: number) => vi.waitFor(async () => { await kick(); expect(events()).toHaveLength(count); });

describe("events/subscribe", () => {
  it("challenges the address, signed, and delivers only once it answers", async () => {
    const { result } = await subscribe({ ttlMs: 3_600_000 });
    expect(result).toMatchObject({ resultType: "complete", id: expect.stringMatching(/^sub_/), cursor: expect.stringMatching(/^c\d+$/), truncated: false });
    expect(Date.parse(result.refreshBefore) - Date.now()).toBeGreaterThan(3_500_000);
    expect(received).toHaveLength(1);
    const [challenge] = received;
    expect(challenge!.body).toMatchObject({ type: "verification", challenge: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(challenge!.headers.get("webhook-id")).toMatch(/^msg_verification_/);
    expect(challenge!.headers.get("X-MCP-Subscription-Id")).toBe(result.id);
    expect(await verifyWebhook(secret, { id: challenge!.headers.get("webhook-id"), timestamp: challenge!.headers.get("webhook-timestamp"), signature: challenge!.headers.get("webhook-signature") }, challenge!.raw)).toBe(true);
    const [row] = await subs();
    expect(row).toMatchObject({ id: result.id, principal_id: grace.user.id, connection_id: graceApp.connectionId, url: HOOK, name: "message.direct" });
  });

  it("keeps the secret sealed", async () => {
    await subscribe();
    const [row] = await subs();
    expect(JSON.stringify(row)).not.toContain(secret.slice(6));
    expect(row!.sealed_secret).toMatch(/^v1\./);
  });

  it("refuses an address that does not echo the challenge, or redirects, and keeps nothing", async () => {
    answer = () => Response.json({ challenge: "wrong" });
    expect((await subscribe()).error).toMatchObject({ code: -32027 });
    answer = () => new Response(null, { status: 302, headers: { Location: "https://other.example/x" } });
    expect((await subscribe()).error).toMatchObject({ code: -32027 });
    answer = () => new Response("nope", { status: 500 });
    expect((await subscribe()).error).toMatchObject({ code: -32027 });
    expect(received.map((hit) => hit.headers.get("webhook-id")?.slice(0, 16))).toEqual(Array(3).fill("msg_verification"));
    expect(await subs()).toEqual([]);
    expect(await workspaceSql("SELECT * FROM partner_event_endpoints")).toEqual([]);
  });

  it("challenges an address once for a person: renewing and a second event do not ask again", async () => {
    await subscribe();
    await subscribe();
    await subscribe({ name: "message.mentioned" });
    expect(received).toHaveLength(1);
    expect(await subs()).toHaveLength(2);
  });

  it("refuses addresses that are not public https, and secrets that are not the spec's", async () => {
    const refused = async (url: unknown, code = -32602) => {
      const { error } = await subscribe({}, graceApp, url as string);
      expect(error?.code, String(url)).toBe(code);
    };
    for (const url of [
      "http://hooks.example/x",
      "https://127.0.0.1/x",
      "https://[::1]/x",
      "https://169.254.169.254/latest/meta-data",
      "https://2130706433/",
      "https://10.1.2.3/",
      "https://localhost/x",
      "https://app.localhost/x",
      "https://db.internal/x",
      "https://printer.local/x",
      "https://intranet/x",
      "https://user:pass@hooks.example/x",
      "https://hooks.example:8443/x",
      "https://hooks.example/x#frag",
      "ftp://hooks.example/x",
      "not a url",
      42,
      "https://inside.example/x",
      "https://meta.example/x",
      "https://mixed.example/x",
      "https://unknown.example/x",
    ]) await refused(url);
    expect(received).toEqual([]);
    for (const bad of ["whsec_c2hvcnQ=", "secret", `whsec_${btoa("x".repeat(65))}`, "whsec_!!!", 5]) {
      secret = bad as string;
      expect((await subscribe()).error?.code, String(bad)).toBe(-32602);
    }
    expect(await subs()).toEqual([]);
  });

  it("grants a time to live within the server's limits, and renewing keeps the subscription and its place", async () => {
    const short = (await subscribe({ ttlMs: 5 })).result;
    expect(Date.parse(short.refreshBefore) - Date.now()).toBeGreaterThan(55_000);
    expect(Date.parse(short.refreshBefore) - Date.now()).toBeLessThanOrEqual(60_000);
    const long = (await subscribe({ ttlMs: null })).result;
    expect(Date.parse(long.refreshBefore) - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    expect(long.id).toBe(short.id);
    expect(long.deliveryStatus).toMatchObject({ active: true, lastError: null });
    expect(await subs()).toHaveLength(1);
  });

  it("lets a subscription lapse, and ends one on request, whether or not it is there", async () => {
    const { id } = (await subscribe()).result;
    await workspaceSql("UPDATE partner_event_subscriptions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?", id);
    await kick();
    expect(await subs()).toEqual([]);
    await subscribe();
    const unsubscribe = () => rpc(graceApp.token, "events/unsubscribe", { name: "message.direct", arguments: {}, delivery: { url: HOOK } });
    expect((await unsubscribe()).result).toMatchObject({ resultType: "complete" });
    expect(await subs()).toEqual([]);
    expect((await unsubscribe()).error).toBeUndefined();
  });

  it("allows only so many subscriptions", async () => {
    for (let n = 0; n < 10; n++) {
      await workspaceSql(
        `INSERT INTO partner_event_subscriptions (id, principal_id, connection_id, url, name, arguments, sealed_secret, cursor, expires_at, created_at) VALUES (?, ?, 'c', ?, 'message.direct', '{}', 'x', 0, '2999-01-01', 'now')`,
        `sub_${n}`, grace.user.id, `https://hooks.example/${n}`,
      );
    }
    expect((await subscribe({}, graceApp, "https://hooks.example/more")).error?.code).toBe(-32025);
    // Renewing one it has is no more.
    expect((await subscribe({}, graceApp, "https://hooks.example/3")).error?.code).not.toBe(-32025);
  });

  it("limits how often a person has addresses challenged", async () => {
    let last;
    for (let n = 0; n < 8; n++) last = await subscribe({}, graceApp, `https://hooks.example/${n}`);
    expect(last!.error?.code).toBe(-32025);
    expect(received.length).toBeLessThanOrEqual(6);
  });
});

describe("delivery", () => {
  it("sends each event signed as Standard Webhooks has it, with the event as its body", async () => {
    const { id } = (await subscribe()).result;
    const room = await direct(ada, grace);
    const message = await adaWrites(room.id, "Please look at this");
    await delivered(1);
    const [hit] = events();
    expect(hit!.body).toMatchObject({ name: "message.direct", data: { messageId: message.id, preview: "Please look at this", sender: { name: "Ada Lovelace" } }, cursor: expect.stringMatching(/^c\d+$/) });
    expect(hit!.headers.get("X-MCP-Subscription-Id")).toBe(id);
    expect(hit!.headers.get("Content-Type")).toBe("application/json");
    const headers = { id: hit!.headers.get("webhook-id"), timestamp: hit!.headers.get("webhook-timestamp"), signature: hit!.headers.get("webhook-signature") };
    expect(headers.signature).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(await verifyWebhook(secret, headers, hit!.raw)).toBe(true);
    // A receiver refuses a body that changed, another secret, an old timestamp, and a missing header.
    expect(await verifyWebhook(secret, headers, hit!.raw.replace("Please", "Pleas"))).toBe(false);
    expect(await verifyWebhook(newSecret(), headers, hit!.raw)).toBe(false);
    expect(await verifyWebhook(secret, headers, hit!.raw, Number(headers.timestamp) + 301)).toBe(false);
    expect(await verifyWebhook(secret, { ...headers, signature: null }, hit!.raw)).toBe(false);
    // The signature is the spec's: HMAC-SHA256 over id.timestamp.body, keyed by the secret's bytes.
    expect(hit!.headers.get("webhook-id")).toMatch(/^msg_evt_/);
    expect(headers.signature).toBe(await signWebhook(secret, headers.id!, Number(headers.timestamp), hit!.raw));
    const [row] = await subs();
    expect(row).toMatchObject({ cursor: Number(hit!.body.cursor.slice(1)), attempts: 0 });
    expect(row!.last_delivery_at).toBeTruthy();
  });

  it("delivers nothing that came before the subscription, and each event once", async () => {
    const room = await direct(ada, grace);
    await adaWrites(room.id, "before");
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    await subscribe();
    await adaWrites(room.id, "after");
    await delivered(1);
    await kick();
    await kick();
    expect(events().map((hit) => hit.body.data.preview)).toEqual(["after"]);
  });

  it("tries again with the same id, later, and moves on once it is delivered", async () => {
    await subscribe();
    answer = (body) => (body.type ? echoing(body) : new Response("later", { status: 503 }));
    const room = await direct(ada, grace);
    await adaWrites(room.id, "retry me");
    await vi.waitFor(async () => { await kick(); expect(events().length).toBeGreaterThanOrEqual(1); });
    const [failing] = (await subs()) as [Record<string, any>];
    expect(failing).toMatchObject({ attempts: 1, last_error: "http_5xx" });
    expect(failing.next_attempt_at).toBeGreaterThan(Date.now() + 1_000);
    const before = events().length;
    await kick();
    expect(events()).toHaveLength(before);
    answer = echoing;
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
    await kick();
    const [first, second] = events() as [(typeof received)[number], (typeof received)[number]];
    expect(second.headers.get("webhook-id")).toBe(first.headers.get("webhook-id"));
    const [after] = await subs();
    expect(after).toMatchObject({ attempts: 0, next_attempt_at: null, last_error: null, failed_since: null });
  });

  it("gives an event up after its last try, says so with a gap before the next, and suspends after three in a row", async () => {
    const { id } = (await subscribe()).result;
    answer = (body) => (body.type ? echoing(body) : new Response("no", { status: 500 }));
    const room = await direct(ada, grace);
    await adaWrites(room.id, "lost");
    await vi.waitFor(async () => {
      await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
      await kick();
      expect((await subs())[0]).toMatchObject({ gap: 1, drops: 1 });
    });
    expect(events()).toHaveLength(MAX_ATTEMPTS);
    await vi.waitFor(async () => expect((await subs())[0]).toMatchObject({ gap: 1, drops: 1, attempts: 0 }));
    answer = echoing;
    await adaWrites(room.id, "next");
    await vi.waitFor(async () => { await kick(); expect(received.some((hit) => hit.body.type === "gap")).toBe(true); });
    const gap = received.find((hit) => hit.body.type === "gap")!;
    expect(gap.headers.get("webhook-id")).toMatch(/^msg_gap_/);
    expect(gap.body.cursor).toMatch(/^c\d+$/);
    await vi.waitFor(async () => { await kick(); expect(events().at(-1)!.body.data.preview).toBe("next"); });
    // Three drops in a row stop delivery until the app subscribes again.
    await workspaceSql("UPDATE partner_event_subscriptions SET drops = 2, gap = 0 WHERE id = ?", id);
    answer = (body) => (body.type ? echoing(body) : new Response("no", { status: 500 }));
    await adaWrites(room.id, "dropped too");
    await vi.waitFor(async () => {
      await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0 WHERE active = 1");
      await kick();
      expect((await subs())[0]).toMatchObject({ active: 0 });
    });
    await vi.waitFor(async () => expect((await subs())[0]).toMatchObject({ active: 0, drops: 3 }));
    answer = echoing;
    expect((await subscribe()).result.deliveryStatus).toMatchObject({ active: true });
    expect((await subs())[0]).toMatchObject({ active: 1, drops: 0 });
  });

  it("does not follow a redirect, and ends a subscription whose receiver says it is gone", async () => {
    await subscribe();
    answer = (body) => (body.type ? echoing(body) : new Response(null, { status: 307, headers: { Location: "https://other.example/stolen" } }));
    const room = await direct(ada, grace);
    await adaWrites(room.id, "redirect");
    await vi.waitFor(async () => { await kick(); expect(events().length).toBeGreaterThanOrEqual(1); });
    expect(internet.seen.some((hit) => hit.host === "other.example")).toBe(false);
    expect((await subs())[0]).toMatchObject({ attempts: 1, last_error: "http_4xx" });
    answer = (body) => (body.type ? echoing(body) : new Response("gone", { status: 410 }));
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
    await kick();
    expect(await subs()).toEqual([]);
  });

  it("checks the address again as it delivers: one that now resolves inside is not sent to", async () => {
    await subscribe();
    internet.addresses["hooks.example"] = ["10.0.0.9"];
    const room = await direct(ada, grace);
    await adaWrites(room.id, "to the inside");
    await vi.waitFor(async () => { await kick(); expect(await subs()).toEqual([]); });
    expect(events()).toEqual([]);
  });
});

describe("the wall at delivery", () => {
  it("delivers nothing of a room its app has been taken out of since the event was kept", async () => {
    const room = await createRoom("Leads", { closedTo: [ada.user.id, grace.user.id], as: ada });
    await subscribe({ name: "message.mentioned" });
    answer = (body) => (body.type ? echoing(body) : new Response("hold", { status: 503 }));
    await adaWrites(room.id, `${mention(grace.user)} one`);
    await vi.waitFor(async () => { await kick(); expect(events()).toHaveLength(1); });
    expect((await api(`/api/rooms/${room.id}/members`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ removedIds: [grace.user.id] }) })).status).toBe(200);
    answer = echoing;
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
    await kick();
    expect(events()).toHaveLength(1);
    const [row] = await subs();
    const [{ seq }] = (await workspaceSql("SELECT max(seq) AS seq FROM partner_events")) as [{ seq: number }];
    expect(row).toMatchObject({ cursor: seq });
  });

  it("does not deliver a DM or private room to a connection that was not allowed them", async () => {
    const reader = await connectApp(ada, "read", grace.user.id);
    await subscribe({}, reader);
    const room = await direct(ada, grace);
    await adaWrites(room.id, "private");
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    await vi.waitFor(async () => { await kick(); expect((await subs())[0]!.cursor).toBeGreaterThan(0); });
    expect(events()).toEqual([]);
  });

  describe("with a pair", () => {
    let pair: string;
    beforeEach(async () => {
      pair = (await createRoom("Pair · agents", { closedTo: [ada.user.id, grace.user.id], as: ada })).id;
      setEventPolicy((db) => ({ ...membershipPolicy(db), agentsPairOf: async (roomId) => (roomId === pair ? pair : null) }));
    });
    const subscribePair = (app = graceApp, id = pair) => subscribe({ name: "agents.message", arguments: { pair: id } }, app);
    const hold = (id: string) => workspaceSql(
      `INSERT INTO partner_events (rseq, event_id, recipient_id, name, pair, room_id, message_id, sender_id, created_at) VALUES (1, 'evt_held', ?, 'agents.message', ?, ?, 'm1', ?, ?)`,
      grace.user.id, id, id, ada.user.id, new Date().toISOString(),
    );

    it("refuses a pair its app is not in, at subscribing", async () => {
      const other = await createRoom("Other · agents", { closedTo: [ada.user.id], as: ada });
      expect((await subscribePair(graceApp, other.id)).error).toMatchObject({ code: -32024 });
      expect(received).toEqual([]);
      expect(await subs()).toEqual([]);
    });

    it("ends the subscription, telling the receiver once, when its app is taken out of the pair", async () => {
      const { id } = (await subscribePair()).result;
      await api(`/api/rooms/${pair}/members`, { method: "PATCH", headers: { Cookie: ada.cookie }, body: JSON.stringify({ removedIds: [grace.user.id] }) });
      await hold(pair);
      await kick();
      expect(await subs()).toEqual([]);
      const ended = received.at(-1)!;
      expect(ended.body).toMatchObject({ type: "terminated", error: { code: -32024, data: { reason: "Access to the pair ended" } } });
      expect(ended.headers.get("X-MCP-Subscription-Id")).toBe(id);
      expect(events()).toEqual([]);
      expect(await verifyWebhook(secret, { id: ended.headers.get("webhook-id"), timestamp: ended.headers.get("webhook-timestamp"), signature: ended.headers.get("webhook-signature") }, ended.raw)).toBe(true);
    });

    it("ends it when the person's account is removed", async () => {
      await subscribePair();
      await hold(pair);
      expect((await api(`/api/account/users/${grace.user.id}`, { method: "DELETE", headers: { Cookie: ada.cookie } })).status).toBe(200);
      await kick();
      expect(await subs()).toEqual([]);
      expect(received.at(-1)!.body).toMatchObject({ type: "terminated", error: { data: { reason: "Access revoked" } } });
      expect(events()).toEqual([]);
      // And what it had asked for answers nothing now.
      expect((await rpc(graceApp.token, "events/poll", { name: "message.direct", cursor: null })).status).toBe(401);
    });

    it("ends it when the app is disconnected", async () => {
      await subscribePair();
      await hold(pair);
      await workspaceSql("DELETE FROM outside_connections WHERE id = ?", graceApp.connectionId);
      await kick();
      expect(await subs()).toEqual([]);
      expect(received.at(-1)!.body.type).toBe("terminated");
      expect(events()).toEqual([]);
    });
  });
});

describe("an agent whose owner is gone", () => {
  /** Owen, a member, and an agent of his with an app, in a DM with him. */
  async function owens() {
    const owen = await joinAs("Owen Owner");
    const { agent, app } = await agentWithApp(ada, owen, "Owen's agent");
    const room = await direct(owen, agent);
    return { owen, agent, app, room };
  }

  it("ends the webhook subscription, and the stream, when the owner is removed", async () => {
    const { owen, app, room } = await owens();
    await subscribe({}, app);
    const stream = await openStream(app.token, { name: "message.direct", arguments: {}, cursor: null, heartbeatMs: 2000 });
    expect((await stream.next()).method).toBe("notifications/events/active");
    const client = await connect(room.id, owen);
    await post(client, "hello agent");
    client.close();
    await delivered(1);
    expect((await api(`/api/account/users/${owen.user.id}`, { method: "DELETE", headers: { Cookie: ada.cookie } })).status).toBe(200);
    // What delivery finds: no live connection, so the subscription ends and the receiver is told.
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = NULL, cursor = 0");
    await kick();
    expect(await subs()).toEqual([]);
    expect(received.at(-1)!.body).toMatchObject({ type: "terminated", error: { data: { reason: "Access revoked" } } });
    // What the stream finds on its next wait.
    let frame = await stream.next(8_000);
    while (frame.method !== "notifications/events/terminated") frame = await stream.next(8_000);
    expect(frame.params.error).toMatchObject({ code: -32024 });
    await stream.close();
    // And the token itself is refused.
    expect((await rpc(app.token, "events/list")).status).toBe(401);
  });
});

describe("what a webhook says", () => {
  it("is read from the room as it is delivered: a message deleted before then is not sent", async () => {
    await subscribe();
    answer = (body) => (body.type ? echoing(body) : new Response("later", { status: 503 }));
    const room = await direct(ada, grace);
    const client = await connect(room.id, ada);
    const message = await post(client, "regret this");
    await vi.waitFor(async () => { await kick(); expect(events()).toHaveLength(1); });
    client.send({ type: "message.delete", messageId: message.id });
    await vi.waitFor(async () => expect(await roomSql(room.id, "SELECT count(*) AS n FROM messages WHERE id = ? AND deleted = 0", message.id)).toEqual([{ n: 0 }]));
    answer = echoing;
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
    await kick();
    expect(events()).toHaveLength(1);
    expect((await subs())[0]!.cursor).toBeGreaterThan(0);
    client.close();
  });

  it("gives an event the same id whoever subscribed, so resubscribing does not deliver it again", async () => {
    await subscribe();
    const room = await direct(ada, grace);
    await adaWrites(room.id, "once only");
    await delivered(1);
    const first = events()[0]!.headers.get("webhook-id");
    await rpc(graceApp.token, "events/unsubscribe", { name: "message.direct", arguments: {}, delivery: { url: HOOK } });
    await subscribe({ cursor: "c0" });
    await delivered(2);
    expect(events()[1]!.headers.get("webhook-id")).toBe(first);
  });
});

describe("the work a run does", () => {
  it("stops sending once its budget is spent and leaves the rest due", async () => {
    await subscribe();
    // Held back until the messages are in, so no run but the one asked for sends.
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = ?", Date.now() + 3_600_000);
    const room = await direct(ada, grace);
    for (let n = 0; n < 4; n++) await adaWrites(room.id, `m${n}`);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 4 }]));
    // A receiver that answers slowly, and a budget shorter than one answer, so a run spends it on the first event.
    await runInDurableObject(workspaceStub(), (workspace: unknown) => {
      (workspace as { eventsLayer: { budgetMs: number } }).eventsLayer.budgetMs = 200;
    });
    let answered = 0;
    answer = async (body) => {
      if (body.type) return echoing(body);
      await new Promise((resolve) => setTimeout(resolve, 400));
      answered++;
      return new Response("ok");
    };
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = NULL");
    // One run, asked for directly with the alarm cleared, so no other run sends beside it.
    const next = await runInDurableObject(workspaceStub(), async (workspace: unknown, state: DurableObjectState) => {
      await state.storage.deleteAlarm();
      return (workspace as { eventsLayer: { deliverDue(): Promise<number | null> } }).eventsLayer.deliverDue();
    });
    expect(next).not.toBeNull();
    // Each answer takes 400 ms, so a second one could not have been answered yet.
    expect(answered).toBe(1);
    const [row] = await subs();
    expect(row).toMatchObject({ cursor: 1, next_attempt_at: null });
    await runInDurableObject(workspaceStub(), (workspace: unknown) => {
      (workspace as { eventsLayer: { budgetMs: number } }).eventsLayer.budgetMs = 20_000;
    });
    answer = echoing;
    await vi.waitFor(async () => { await kick(); expect(events().length).toBe(4); });
  });

  it("sends to several receivers at once, a few at a time", async () => {
    for (const n of [1, 2, 3, 4]) await subscribe({}, graceApp, `https://hooks.example/${n}`);
    const room = await direct(ada, grace);
    let live = 0;
    let most = 0;
    answer = async (body) => {
      if (body.type) return echoing(body);
      live++;
      most = Math.max(most, live);
      await new Promise((resolve) => setTimeout(resolve, 100));
      live--;
      return new Response("ok");
    };
    await adaWrites(room.id, "to all four");
    await vi.waitFor(async () => { await kick(); expect(events()).toHaveLength(4); });
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
  });

  it("tries again later when the resolver does not answer, and gives up for good only on a private address", async () => {
    await subscribe();
    const room = await direct(ada, grace);
    delete internet.addresses["hooks.example"];
    await adaWrites(room.id, "resolver down");
    await vi.waitFor(async () => { await kick(); expect((await subs())[0]).toMatchObject({ attempts: 1, last_error: "connection_refused" }); });
    expect(await subs()).toHaveLength(1);
    internet.addresses["hooks.example"] = ["93.184.216.34"];
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
    await kick();
    expect(events()).toHaveLength(1);
  });

  it("prunes from the alarm, once an hour: events past a week, and addresses nobody subscribes to", async () => {
    await workspaceSql(`INSERT INTO partner_events (rseq, event_id, recipient_id, name, room_id, message_id, sender_id, created_at) VALUES (1, 'evt_old', ?, 'message.direct', 'r', 'm', 'x', '2020-01-01T00:00:00.000Z')`, grace.user.id);
    await workspaceSql(`INSERT INTO partner_event_counters (recipient_id, last) VALUES (?, 1) ON CONFLICT DO UPDATE SET last = 1`, grace.user.id);
    await workspaceSql(`INSERT INTO partner_event_endpoints (principal_id, url, verified_at) VALUES (?, 'https://gone.example/x', '2020-01-01T00:00:00.000Z')`, grace.user.id);
    await kick();
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 0 }]);
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_event_endpoints")).toEqual([{ n: 0 }]);
    expect(await workspaceSql("SELECT floor FROM partner_event_counters WHERE recipient_id = ?", grace.user.id)).toEqual([{ floor: 1 }]);
    const [{ value }] = (await workspaceSql("SELECT value FROM partner_event_state WHERE key = 'pruned_at'")) as [{ value: number }];
    expect(Date.now() - value).toBeLessThan(60_000);
    // Not again within the hour.
    await workspaceSql(`INSERT INTO partner_events (rseq, event_id, recipient_id, name, room_id, message_id, sender_id, created_at) VALUES (2, 'evt_old2', ?, 'message.direct', 'r', 'm2', 'x', '2020-01-01T00:00:00.000Z')`, grace.user.id);
    await kick();
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]);
  });
});

describe("the read scope at delivery", () => {
  it("ends a subscription whose connection may no longer read", async () => {
    await subscribe();
    const room = await direct(ada, grace);
    await workspaceSql("UPDATE outside_connections SET scope = 'write' WHERE id = ?", graceApp.connectionId);
    await adaWrites(room.id, "after it could read");
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 1 }]));
    await workspaceSql("UPDATE partner_event_subscriptions SET next_attempt_at = 0");
    await kick();
    expect(await subs()).toEqual([]);
    expect(events()).toEqual([]);
  });
});
