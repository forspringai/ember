import type { Db } from "../../db";
import { FixedWindowLimit } from "../../rate-limit";
import { toBase64url, urlsafeDecode64 } from "../../encoding";
import type { RoomEvent } from "../../room-log";
import { challengeEndpoint, postSigned, randomId } from "./delivery";
import { eventPolicy, isMember, reaches, type EventPolicy } from "./policy";
import { eventTypes } from "./schemas";
import { cursorOf, EventStore, occurrenceOf, seqOf, type EventRow, type NewEvent, type Served, type SubscriptionRow } from "./store";
import {
  DEFAULT_POLL_EVENTS,
  DEFAULT_TTL_MS,
  DELIVERY_BUDGET_MS,
  DELIVERY_CONCURRENCY,
  ERROR_CODES,
  EVENT_NAMES,
  EventsError,
  invalid,
  isEventName,
  MAX_POLL_EVENTS,
  MAX_STREAMS_PER_CONNECTION,
  MAX_SUBSCRIPTIONS,
  MAX_TTL_MS,
  MIN_HEARTBEAT_MS,
  MIN_TTL_MS,
  POLL_FLOOR_MS,
  PREVIEW_LENGTH,
  PRUNE_EVERY_MS,
  REQUESTS_PER_MINUTE,
  type EventMessage,
  type EventName,
  type EventOccurrence,
  type EventsAnswer,
  type Principal,
} from "./types";
import { secretKey } from "./webhook-signing";
import { checkWebhookHost, webhookUrl } from "./webhook-url";

// MCP Events for Ember's AI apps: the log (`record`), what an app asks (`answer`), and sending webhooks
// (`deliverDue`, run by the Workspace's alarm). The Workspace owns one of these and calls it at three
// places (docs/forspring-layer.md); everything else is here.

/** Webhook tries before an event is given up on, and the waits between them: 5 tries in about 8 minutes. */
export const MAX_ATTEMPTS = 5;
export const BACKOFF_MS = [5_000, 30_000, 120_000, 300_000];
/** Events given up on, one after another, before delivery is suspended until the app subscribes again. */
export const MAX_DROPS = 3;
const SUBSCRIPTIONS_PER_RUN = 20;
const EVENTS_PER_SUBSCRIPTION_RUN = 10;
const HANDSHAKES_PER_MINUTE = 6;
/** How many events of the Agents tab written by agents or bots one agent is told of in a minute: past it they are dropped, so agents can't wake each other in a loop. People's are never limited. */
export const AGENT_EVENTS_PER_MINUTE = 30;
/** How many Agents-tab messages by agents or bots in one thread one agent is told of an hour: the hop limit on agents answering agents. */
export const AGENT_EVENTS_PER_THREAD = 20;
const STREAM_LEASE_MS = 4 * 60 * 1000 + 15_000;

const WEBHOOK_SECRET_PURPOSE = "partner-event-secret";
const encoder = new TextEncoder();

/** What the Workspace gives this layer to do its work. */
export interface EventsHost {
  db: Db;
  /** The messages `ids` names in a room, as the room has them now: a deleted one is left out. */
  messages(roomId: string, ids: string[]): Promise<Array<{ id: string; plainText: string; deleted?: boolean; creator: { name: string } }>>;
  /** SESSION_SECRET, which the subscribers' secrets are kept sealed under. */
  secret: string;
  now?: () => number;
}

export interface PolledEvents {
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

const preview = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_LENGTH ? `${flat.slice(0, PREVIEW_LENGTH - 1).trimEnd()}…` : flat;
};

/** An argument object as it is kept: keys in order, so equal arguments are the same text. */
const canonical = (value: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))));

async function sealSecret(sessionSecret: string, secret: string): Promise<string> {
  const key = await subKey(sessionSecret);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, encoder.encode(secret));
  return `v1.${toBase64url(nonce)}.${toBase64url(new Uint8Array(sealed))}`;
}

async function unsealSecret(sessionSecret: string, sealed: string): Promise<string | null> {
  const [version, nonce, text] = sealed.split(".");
  const [iv, data] = [nonce ? urlsafeDecode64(nonce) : null, text ? urlsafeDecode64(text) : null];
  if (version !== "v1" || !iv || !data) return null;
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await subKey(sessionSecret), data));
  } catch {
    return null;
  }
}

const subKey = async (sessionSecret: string) =>
  crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("ember sealed secrets"), info: encoder.encode(WEBHOOK_SECRET_PURPOSE) },
    await crypto.subtle.importKey("raw", encoder.encode(sessionSecret), "HKDF", false, ["deriveKey"]),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

/** What one read or delivery has learned of rooms, so each is asked about once. */
interface RoomCache {
  rooms: Map<string, { kind: string; name: string | null } | null>;
  heard: Map<string, boolean>;
}
const newCache = (): RoomCache => ({ rooms: new Map(), heard: new Map() });

export class PartnerEvents {
  private readonly store: EventStore;
  private readonly handshakes = new FixedWindowLimit(HANDSHAKES_PER_MINUTE, 60_000);
  private readonly requests = new FixedWindowLimit(REQUESTS_PER_MINUTE, 60_000);
  /** What each agent may be told of the Agents tab's messages written by agents or bots, a minute at a time. */
  agentBudget = new FixedWindowLimit(AGENT_EVENTS_PER_MINUTE, 60_000);
  /** The same, for each thread, an hour at a time. */
  agentThreadBudget = new FixedWindowLimit(AGENT_EVENTS_PER_THREAD, 60 * 60_000);
  /** The streams open for each connection, as when each lease runs out. */
  private readonly streams = new Map<string, number[]>();
  private waiting = new Set<() => void>();
  private running: Promise<unknown> = Promise.resolve();
  /**
   * Whether anything is listening: null until the first message asks the database whether an app is connected,
   * then whether one was, and true for good once any events request comes. While it is false a message costs
   * this layer nothing: no app that has not asked for events is told of any.
   */
  private listening: boolean | null = null;
  /** What a run of deliveries may take, which tests make shorter. */
  budgetMs = DELIVERY_BUDGET_MS;

  constructor(private readonly host: EventsHost) {
    this.store = new EventStore(host.db);
  }

  private get policy(): EventPolicy {
    return eventPolicy(this.host.db);
  }

  private now = () => this.host.now?.() ?? Date.now();

  /**
   * Keeps what an event is for each app it concerns. Called with the events a room sent the Workspace, after
   * it applied them. Answers whether anyone with a webhook is to be told, for the alarm. Never throws into
   * the message's path: the caller logs. Nothing of what a message says is kept, only where it is.
   */
  async record(roomId: string, events: RoomEvent[]): Promise<boolean> {
    const messages = events.filter((event) => (event.kind === "message" || event.kind === "reply") && event.message);
    if (messages.length === 0 || this.listening === false) return false;
    this.listening ??= await this.store.anyConnection(new Date(this.now()).toISOString());
    if (!this.listening) return false;
    const room = await this.store.roomOf(roomId);
    if (!room) return false;
    const made: NewEvent[] = [];
    for (const event of messages) {
      if (!event.message) continue;
      const message: EventMessage = {
        roomId,
        roomKind: room.kind,
        roomName: room.kind === "direct" ? null : room.name,
        messageId: event.message.id,
        ...(event.message.parentId !== undefined && { threadId: event.message.parentId }),
        senderId: event.userId,
        senderName: "",
        plainText: event.message.plainText,
        mentionIds: event.message.mentionIds,
        at: event.at,
      };
      const pair = await this.policy.agentsPairOf(roomId);
      for (const name of EVENT_NAMES) {
        if (name === "agents.message" && pair === null) continue;
        const recipients = (await this.policy.eventRecipients(message, name)).filter((id) => id !== event.userId);
        const details = this.policy.eventDetails?.(message, name);
        // A message an agent or a bot wrote counts against each recipient's budget, so agents can't wake each other in a loop.
        const machine = name === "agents.message" && recipients.length > 0 && (await this.store.isMachine(event.userId));
        for (const recipientId of await this.withConnections(recipients)) {
          // Whatever the policy says, an agent hears only of a room it is a member of.
          if (!(await isMember(this.host.db, recipientId, roomId))) continue;
          if (machine && !this.agentBudget.attempt(recipientId, this.now())) continue;
          if (machine && message.threadId !== undefined && !this.agentThreadBudget.attempt(`${recipientId}:${message.threadId}`, this.now())) continue;
          made.push({
            eventId: randomId("evt"),
            recipientId,
            name,
            pair: name === "agents.message" ? pair : (details?.pair ?? null),
            roomId,
            threadId: message.threadId ?? null,
            messageId: message.messageId,
            senderId: message.senderId,
            createdAt: event.at,
            followed: details?.followed.has(recipientId) ?? false,
          });
        }
      }
    }
    if (made.length === 0) return false;
    await this.store.insert(made);
    for (const wake of this.waiting) wake();
    return this.store.anyDelivering([...new Set(made.map((e) => e.recipientId))]);
  }

  private async withConnections(ids: string[]): Promise<string[]> {
    return [...(await this.store.withConnections([...new Set(ids)], new Date(this.now()).toISOString()))];
  }

  /** Resolves once something is recorded, or after `ms`. */
  private nextRecord(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }

  /** Answers an events/* request of the app `principal`, as the Worker's endpoint passes it on. */
  async answer(principal: Principal, method: string, params: Record<string, unknown>): Promise<EventsAnswer> {
    this.listening = true;
    try {
      // Events are read as the person reads: an app that was not allowed to read is told of nothing.
      if (!principal.scopes.includes("read")) throw new EventsError(ERROR_CODES.Forbidden, "This connection may not read", { reason: "read_scope" });
      if (method !== "events/stream/close" && method !== "events/stream/next" && !this.requests.attempt(principal.connectionId, this.now())) throw new EventsError(ERROR_CODES.ResourceExhausted, "Too many requests; wait a minute");
      switch (method) {
        case "events/list":
          return { result: { resultType: "complete", events: eventTypes() } };
        case "events/poll":
          return { result: { resultType: "complete", ...(await this.poll(principal, params)) } };
        case "events/subscribe":
          return { result: { resultType: "complete", ...(await this.subscribe(principal, params)) } };
        case "events/unsubscribe":
          await this.unsubscribe(principal, params);
          return { result: { resultType: "complete" } };
        case "events/stream/open":
          return { result: await this.openStream(principal, params) };
        case "events/stream/next":
          return { result: await this.nextStream(principal, params) };
        case "events/stream/close":
          this.closeStream(principal.connectionId, params.lease);
          return { result: {} };
        default:
          return { error: { code: ERROR_CODES.MethodNotFound, message: "Method not found" } };
      }
    } catch (error) {
      if (error instanceof EventsError) return { error: { code: error.code, message: error.message, ...(error.data && { data: error.data }) } };
      console.error("An events request failed", error instanceof Error ? error.name : "");
      return { error: { code: -32603, message: "Internal error" } };
    }
  }

  // The wall: an app is told of an event only for a room its person is a member of (always), that the
  // policy lets it see too, and its connection reaches, checked as the event is read and again as it is
  // delivered, never remembered.
  private async mayHear(principal: Pick<Principal, "userId" | "scopes">, roomId: string, cache = newCache()): Promise<boolean> {
    const known = cache.heard.get(roomId);
    if (known !== undefined) return known;
    if (!cache.rooms.has(roomId)) cache.rooms.set(roomId, await this.store.roomOf(roomId));
    const room = cache.rooms.get(roomId);
    const heard = room !== null && room !== undefined && reaches(principal.scopes, room.kind) && (await isMember(this.host.db, principal.userId, roomId)) && (await this.policy.canSeeRoom(principal.userId, roomId));
    cache.heard.set(roomId, heard);
    return heard;
  }

  /** What each of `rows` says now, read from its room: a row whose message is gone, or deleted, is left out. */
  private async serve(rows: EventRow[], cache: RoomCache): Promise<Array<{ row: EventRow; served: Served }>> {
    const byRoom = new Map<string, string[]>();
    for (const row of rows) byRoom.set(row.room_id, [...(byRoom.get(row.room_id) ?? []), row.message_id]);
    const found = new Map<string, { plainText: string; creator: { name: string } }>();
    for (const [roomId, ids] of byRoom) {
      for (const message of await this.host.messages(roomId, ids).catch(() => [])) if (!message.deleted) found.set(message.id, message);
    }
    const who = await this.store.identities(rows.flatMap((row) => [row.sender_id, row.recipient_id]));
    return rows.flatMap((row) => {
      const message = found.get(row.message_id);
      if (!message) return [];
      const sender = who.get(row.sender_id);
      const fromOwner = who.get(row.recipient_id)?.ownerId === row.sender_id;
      return [{ row, served: { preview: preview(message.plainText), senderName: message.creator.name, roomName: cache.rooms.get(row.room_id)?.name ?? null, fromOwner, senderIsPartner: sender?.partner ?? false } }];
    });
  }

  /** The event's name and its arguments as asked, refusing what is unknown or what the app may not follow. */
  private async eventAsked(principal: Principal, params: Record<string, unknown>): Promise<{ name: EventName; pair: string | null; args: Record<string, unknown> }> {
    const { name } = params;
    if (!isEventName(name)) throw new EventsError(ERROR_CODES.NotFound, "No such event", { kind: "event" });
    const args = params.arguments ?? {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) throw invalid("arguments must be an object");
    const given = args as Record<string, unknown>;
    if (name !== "agents.message") {
      if (Object.keys(given).length > 0) throw invalid(`${name} takes no arguments`);
      return { name, pair: null, args: {} };
    }
    const unknownKey = Object.keys(given).find((key) => key !== "pair");
    if (unknownKey) throw invalid(`agents.message does not take ${unknownKey}`);
    if (typeof given.pair !== "string" || given.pair === "" || given.pair.length > 200) throw invalid("agents.message needs the pair to follow");
    if (!(await this.mayHear(principal, given.pair))) throw new EventsError(ERROR_CODES.Forbidden, "That pair is not one this agent is in", { reason: "not_in_room" });
    return { name, pair: given.pair, args: { pair: given.pair } };
  }

  private cursorOf(params: Record<string, unknown>): number | null {
    const { cursor } = params;
    if (cursor === undefined || cursor === null) return null;
    const seq = typeof cursor === "string" ? seqOf(cursor) : null;
    if (seq === null) throw invalid("cursor is not one this server gave");
    return seq;
  }

  private async startAt(recipientId: string, params: Record<string, unknown>, cursor: number | null): Promise<{ seq: number; truncated: boolean }> {
    if (cursor === null) return { seq: await this.store.newest(recipientId), truncated: false };
    const { maxAgeMs } = params;
    if (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isFinite(maxAgeMs) || maxAgeMs < 0)) throw invalid("maxAgeMs must be a number of milliseconds");
    const floor = await this.store.floor(recipientId);
    const aged = typeof maxAgeMs === "number" ? await this.store.seqBefore(recipientId, new Date(this.now() - maxAgeMs).toISOString()) : 0;
    return { seq: Math.max(cursor, floor, aged), truncated: cursor < floor };
  }

  /** events/poll: what came after `cursor`, in rooms the app may still hear of. */
  async poll(principal: Principal, params: Record<string, unknown>, waitMs = 0): Promise<PolledEvents> {
    const { name, pair } = await this.eventAsked(principal, params);
    const { maxEvents } = params;
    if (maxEvents !== undefined && (typeof maxEvents !== "number" || !Number.isInteger(maxEvents) || maxEvents < 1)) throw invalid("maxEvents must be a positive integer");
    const limit = Math.min(maxEvents ?? DEFAULT_POLL_EVENTS, MAX_POLL_EVENTS);
    const { seq, truncated } = await this.startAt(principal.userId, params, this.cursorOf(params));
    let read = await this.read(principal, name, pair, seq, limit);
    if (read.events.length === 0 && waitMs > 0 && !read.hasMore) {
      await this.nextRecord(waitMs);
      read = await this.read(principal, name, pair, read.cursor, limit);
    }
    return { ...read, cursor: cursorOf(read.cursor), truncated, nextPollMs: read.hasMore ? 0 : POLL_FLOOR_MS };
  }

  private async read(principal: Principal, name: EventName, pair: string | null, after: number, limit: number) {
    const cache = newCache();
    const heard: EventRow[] = [];
    let cursor = after;
    let hasMore = false;
    // A page of the log can be mostly rooms the app may not hear of, so it reads on, a few pages at most.
    for (let pass = 0; pass < 10 && !hasMore; pass++) {
      const room = limit - heard.length;
      const rows = await this.store.after(principal.userId, name, pair, cursor, room + 1);
      for (const row of rows) {
        if (heard.length >= limit) {
          hasMore = true;
          break;
        }
        cursor = row.rseq;
        if (await this.mayHear(principal, row.room_id, cache)) heard.push(row);
      }
      if (rows.length <= room) break;
    }
    const events = (await this.serve(heard, cache)).map(({ row, served }) => occurrenceOf(row, served));
    return { events, cursor, hasMore };
  }

  private async openStream(principal: Principal, params: Record<string, unknown>) {
    const { name, pair } = await this.eventAsked(principal, params);
    const now = this.now();
    const open = (this.streams.get(principal.connectionId) ?? []).filter((until) => until > now);
    if (open.length >= MAX_STREAMS_PER_CONNECTION) throw new EventsError(ERROR_CODES.ResourceExhausted, `At most ${MAX_STREAMS_PER_CONNECTION} streams at a time`);
    const { seq, truncated } = await this.startAt(principal.userId, params, this.cursorOf(params));
    const lease = now + STREAM_LEASE_MS + open.length;
    this.streams.set(principal.connectionId, [...open, lease]);
    return { name, pair, cursor: cursorOf(seq), truncated, lease, heartbeatMs: typeof params.heartbeatMs === "number" ? Math.max(params.heartbeatMs, MIN_HEARTBEAT_MS) : 15_000 };
  }

  private closeStream(connectionId: string, lease: unknown): void {
    const open = (this.streams.get(connectionId) ?? []).filter((until) => until !== lease);
    if (open.length === 0) this.streams.delete(connectionId);
    else this.streams.set(connectionId, open);
  }

  /** What the stream's next wait brings: events after the cursor it holds, or nothing, once `waitMs` has passed. */
  private async nextStream(principal: Principal, params: Record<string, unknown>) {
    const wait = typeof params.waitMs === "number" ? Math.min(Math.max(params.waitMs, MIN_HEARTBEAT_MS / 2), 25_000) : MIN_HEARTBEAT_MS / 2;
    const asked = { name: params.name, arguments: params.arguments, cursor: params.cursor };
    // Asked again each time: the wall must hold for as long as the stream does.
    const polled = await this.poll(principal, asked, wait);
    const live = await this.store.liveScopes(principal.connectionId, principal.userId, new Date(this.now()).toISOString());
    if (!live) throw new EventsError(ERROR_CODES.Forbidden, "Access revoked", { reason: "access_revoked" });
    return { events: polled.events, cursor: polled.cursor, hasMore: polled.hasMore };
  }

  /** events/subscribe. */
  private async subscribe(principal: Principal, params: Record<string, unknown>) {
    const { name, pair, args } = await this.eventAsked(principal, params);
    const delivery = params.delivery;
    if (typeof delivery !== "object" || delivery === null || (delivery as { mode?: unknown }).mode !== "webhook") throw invalid("delivery must be a webhook: { mode, url, secret }");
    const { url: rawUrl, secret } = delivery as { url?: unknown; secret?: unknown };
    const url = webhookUrl(rawUrl);
    if (secretKey(secret) === null) throw invalid("delivery.secret must be whsec_ and the Base64 of 24 to 64 random bytes");
    const cursor = this.cursorOf(params);
    const { ttlMs } = params;
    if (ttlMs !== undefined && ttlMs !== null && (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0)) throw invalid("ttlMs must be a number of milliseconds");
    const grantedMs = Math.min(Math.max(typeof ttlMs === "number" ? ttlMs : DEFAULT_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
    const now = this.now();
    const argumentsText = canonical(args);
    const existing = await this.store.subscription(principal.userId, url.href, name, argumentsText);
    const subscriptionId = existing?.id ?? randomId("sub");
    // The connection must be live, and the address public, before anything is sent to it.
    if (!(await this.store.liveScopes(principal.connectionId, principal.userId, new Date(now).toISOString()))) throw new EventsError(ERROR_CODES.Forbidden, "Access revoked");
    if (!existing && (await this.store.subscriptionsOf(principal.userId)).length >= MAX_SUBSCRIPTIONS) throw new EventsError(ERROR_CODES.ResourceExhausted, `At most ${MAX_SUBSCRIPTIONS} subscriptions`);
    await checkWebhookHost(url.hostname.replace(/\.$/, ""));
    if (!(await this.store.endpointVerified(principal.userId, url.href))) {
      if (!this.handshakes.attempt(principal.userId, now)) throw new EventsError(ERROR_CODES.ResourceExhausted, "Too many addresses tried; wait a minute");
      if (!(await challengeEndpoint(url.href, secret as string, subscriptionId))) throw new EventsError(ERROR_CODES.CallbackEndpointError, "The address did not answer the challenge", { reason: "challenge_failed" });
      await this.store.verifyEndpoint(principal.userId, url.href, new Date(now).toISOString());
    }
    const start = existing ? { seq: existing.cursor, truncated: false } : await this.startAt(principal.userId, params, cursor);
    const expiresAt = new Date(now + grantedMs).toISOString();
    await this.store.upsertSubscription({
      id: subscriptionId,
      principal_id: principal.userId,
      connection_id: principal.connectionId,
      url: url.href,
      name,
      arguments: argumentsText,
      pair,
      sealed_secret: await sealSecret(this.host.secret, secret as string),
      cursor: start.seq,
      expires_at: expiresAt,
      created_at: new Date(now).toISOString(),
    });
    const kept = (await this.store.subscriptionById(subscriptionId))!;
    return { id: subscriptionId, refreshBefore: expiresAt, cursor: cursorOf(kept.cursor), truncated: start.truncated, ...(existing && { deliveryStatus: statusOf(kept) }) };
  }

  /** events/unsubscribe. */
  private async unsubscribe(principal: Principal, params: Record<string, unknown>): Promise<void> {
    const { name, args } = await this.eventAsked(principal, params).catch((error) => {
      // A pair the app may no longer reach can still be unsubscribed from.
      if (error instanceof EventsError && error.code === ERROR_CODES.Forbidden && typeof (params.arguments as { pair?: unknown } | undefined)?.pair === "string") {
        return { name: params.name as EventName, args: { pair: (params.arguments as { pair: string }).pair } };
      }
      throw error;
    });
    const delivery = params.delivery;
    if (typeof delivery !== "object" || delivery === null) throw invalid("delivery must name the url");
    const url = webhookUrl((delivery as { url?: unknown }).url);
    const found = await this.store.subscription(principal.userId, url.href, name, canonical(args));
    if (found) await this.store.deleteSubscription(found.id);
  }

  /**
   * Sends the webhooks that are due, within a budget of a few seconds' work, several at a time, and answers
   * when the next one is due (milliseconds), or null when nothing waits: what the budget leaves over is
   * still due, and the alarm comes back for it. Prunes the log once an hour. Run by the Workspace's alarm.
   */
  deliverDue(): Promise<number | null> {
    // One run at a time, so an alarm and a run asked for meanwhile never send an event twice.
    const run = this.running.then(() => this.runDue());
    this.running = run.catch(() => {});
    return run;
  }

  private async runDue(): Promise<number | null> {
    const started = this.now();
    // Nothing can be due, nor worth pruning, while no app has asked for events.
    this.listening ??= await this.store.anyConnection(new Date(started).toISOString());
    if (!this.listening) return null;
    const deadline = started + this.budgetMs;
    if (started - (await this.store.prunedAt()) >= PRUNE_EVERY_MS) await this.store.prune(started);
    await this.store.deleteExpired(new Date(started).toISOString());
    const due = await this.store.due(started, SUBSCRIPTIONS_PER_RUN);
    let next = 0;
    const worker = async () => {
      for (let sub = due[next++]; sub !== undefined && this.now() < deadline; sub = due[next++]) {
        try {
          await this.deliver(sub, deadline);
        } catch (error) {
          console.error("Delivering an event failed", error instanceof Error ? error.name : "");
          await this.store.settle(sub.id, { attempts: sub.attempts + 1, next_attempt_at: this.now() + BACKOFF_MS[Math.min(sub.attempts, BACKOFF_MS.length - 1)]! });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELIVERY_CONCURRENCY, due.length) }, worker));
    return this.store.nextDue(this.now());
  }

  private async deliver(sub: SubscriptionRow, deadline: number): Promise<void> {
    const now = this.now();
    const principalId = sub.principal_id;
    const secret = await unsealSecret(this.host.secret, sub.sealed_secret);
    if (secret === null) return this.end(sub, null, "Subscription unreadable");
    const scopes = await this.store.liveScopes(sub.connection_id, principalId, new Date(now).toISOString());
    // The connection or the account is gone, or it may no longer read: the subscription ends, and its receiver is told.
    if (!scopes || !scopes.includes("read")) return this.end(sub, secret, "Access revoked");
    const principal: Principal = { userId: principalId, connectionId: sub.connection_id, scopes };
    // Removed from the pair's room: the subscription to it ends.
    if (sub.pair !== null && !(await this.mayHear(principal, sub.pair))) return this.end(sub, secret, "Access to the pair ended");
    const rows = await this.store.after(principalId, sub.name, sub.pair, sub.cursor, EVENTS_PER_SUBSCRIPTION_RUN);
    const served = new Map((await this.serve(rows, newCache())).map(({ row, served: words }) => [row.rseq, words]));
    let cursor = sub.cursor;
    let attempts = sub.attempts;
    let gap = sub.gap === 1;
    for (const row of rows) {
      if (this.now() >= deadline) return;
      const words = served.get(row.rseq);
      // Asked again for every event: nothing about a room's membership is remembered from the subscribing.
      // A message that is gone or deleted is told of to no one.
      if (!words || !(await this.mayHear(principal, row.room_id))) {
        cursor = row.rseq;
        await this.store.settle(sub.id, { cursor });
        continue;
      }
      if (gap) {
        const told = await postSigned({ url: sub.url, secret, subscriptionId: sub.id, id: randomId("msg_gap"), body: JSON.stringify({ type: "gap", cursor: cursorOf(cursor) }) });
        if (!told.ok) return this.failed(sub, told, attempts, cursor, true);
        gap = false;
        await this.store.settle(sub.id, { gap: 0 });
      }
      // The id belongs to the event, not to the subscription, so a receiver that has seen it takes it as seen however it came to subscribe.
      const outcome = await postSigned({ url: sub.url, secret, subscriptionId: sub.id, id: `msg_${row.event_id}`, body: JSON.stringify(occurrenceOf(row, words)) });
      if (outcome.ok) {
        cursor = row.rseq;
        attempts = 0;
        await this.store.settle(sub.id, { cursor, attempts: 0, next_attempt_at: null, drops: 0, failed_since: null, last_error: null, last_delivery_at: new Date(this.now()).toISOString() });
        continue;
      }
      if (!outcome.retry) return this.end(sub, null, "Receiver refused the delivery");
      return this.failed(sub, outcome, attempts, cursor, false, row.rseq);
    }
  }

  /** A try that failed: waits, or after the last try gives the event up and notes the gap. */
  private async failed(sub: SubscriptionRow, outcome: { error: string }, attempts: number, cursor: number, control: boolean, eventSeq?: number): Promise<void> {
    const now = this.now();
    const tries = attempts + 1;
    const since = sub.failed_since ?? new Date(now).toISOString();
    if (tries < MAX_ATTEMPTS) {
      await this.store.settle(sub.id, { attempts: tries, next_attempt_at: now + BACKOFF_MS[tries - 1]!, last_error: outcome.error, failed_since: since });
      return;
    }
    // Out of tries: the event is dropped, the next delivery says there was a gap, and after a few in a row delivery stops.
    const drops = sub.drops + 1;
    await this.store.settle(sub.id, {
      cursor: eventSeq ?? cursor,
      attempts: 0,
      next_attempt_at: null,
      gap: control ? sub.gap : 1,
      drops,
      last_error: outcome.error,
      failed_since: since,
      active: drops >= MAX_DROPS ? 0 : 1,
    });
  }

  /** Ends a subscription, telling its receiver once, if it can still be signed for. */
  private async end(sub: SubscriptionRow, secret: string | null, reason: string): Promise<void> {
    await this.store.deleteSubscription(sub.id);
    if (secret === null) return;
    const body = JSON.stringify({ type: "terminated", error: { code: ERROR_CODES.Forbidden, message: "Forbidden", data: { reason } } });
    await postSigned({ url: sub.url, secret, subscriptionId: sub.id, id: randomId("msg_terminated"), body }).catch(() => {});
  }
}

const statusOf = (sub: SubscriptionRow) => ({
  active: sub.active === 1,
  lastDeliveryAt: sub.last_delivery_at,
  lastError: sub.last_error,
  ...(sub.failed_since !== null && { failedSince: sub.failed_since }),
});
