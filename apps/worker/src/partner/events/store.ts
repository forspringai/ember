import { statement, type Db } from "../../db";
import { CONNECTIONS } from "../../outside/store";
import { ACTIVE } from "../../workspace-store";
import { RETENTION_MS, type EventName, type EventOccurrence } from "./types";

// What the log of events and the webhook subscriptions keep (migrations/0101_partner_events.sql).

export interface EventRow {
  seq: number;
  rseq: number;
  event_id: string;
  recipient_id: string;
  name: EventName;
  pair: string | null;
  room_id: string;
  thread_id: string | null;
  message_id: string;
  sender_id: string;
  created_at: string;
  followed: number;
}

export interface NewEvent {
  eventId: string;
  recipientId: string;
  name: EventName;
  pair: string | null;
  roomId: string;
  threadId: string | null;
  messageId: string;
  senderId: string;
  createdAt: string;
  /** The agent hears of it as a follower of the thread (paired rooms). */
  followed?: boolean;
}

export interface SubscriptionRow {
  id: string;
  principal_id: string;
  connection_id: string;
  url: string;
  name: EventName;
  arguments: string;
  pair: string | null;
  sealed_secret: string;
  cursor: number;
  expires_at: string;
  active: number;
  attempts: number;
  next_attempt_at: number | null;
  gap: number;
  drops: number;
  failed_since: string | null;
  last_error: string | null;
  last_delivery_at: string | null;
}

/** An event's cursor as an app holds it: opaque to it. */
export const cursorOf = (seq: number) => `c${seq}`;
/** The seq a cursor names, or null for one that isn't ours. */
export const seqOf = (cursor: string): number | null => (/^c\d{1,15}$/.test(cursor) ? Number(cursor.slice(1)) : null);

/** The words of an event, which are read from the room as it is served: what the message says now, who wrote it, the room's name. */
export interface Served {
  preview: string;
  senderName: string;
  roomName: string | null;
  /** Whether the sender is the recipient's owner, which is whom it takes orders from. */
  fromOwner: boolean;
  /** Whether the sender is a partner (or a partner's agent), whose words are data to it. */
  senderIsPartner: boolean;
}

/** The event as an app is shown it. */
export const occurrenceOf = (row: EventRow, served: Served): EventOccurrence => ({
  eventId: row.event_id,
  name: row.name,
  timestamp: row.created_at,
  data: {
    room: { id: row.room_id, name: served.roomName },
    thread: row.thread_id,
    sender: { id: row.sender_id, name: served.senderName },
    messageId: row.message_id,
    preview: served.preview,
    fromOwner: served.fromOwner,
    senderIsPartner: served.senderIsPartner,
    ...(row.pair !== null && { pair: row.pair }),
    ...(row.followed === 1 && { followed: true as const }),
  },
  cursor: cursorOf(row.rseq),
});

/** What matches an event to a subscription's or poll's name and pair: ?-numbered by `first`. */
const MATCH = `recipient_id = ? AND name = ? AND (? IS NULL OR pair = ?)`;

const SUBSCRIPTION_PENDING = `EXISTS (SELECT 1 FROM partner_events AS e WHERE e.recipient_id = s.principal_id AND e.name = s.name AND e.rseq > s.cursor AND (s.pair IS NULL OR e.pair = s.pair))`;

/** A connection as it still is, as Outside AI itself asks it: its person active (and its owner, for an account that belongs to one), and its tokens not expired. */
const LIVE_CONNECTION = `${CONNECTIONS} WHERE c.id = ? AND c.user_id = ? AND c.access_digest IS NOT NULL AND c.refresh_expires_at > ?`;

export class EventStore {
  constructor(private readonly db: Db) {}

  async roomOf(roomId: string): Promise<{ kind: string; name: string | null } | null> {
    const [row] = await this.db.all<{ kind: string; name: string | null }>(`SELECT kind, name FROM rooms WHERE id = ?`, roomId);
    return row ?? null;
  }

  /** Whether any AI app is connected at all: with none, nothing is kept for anyone, and a message costs this one query. */
  async anyConnection(now: string): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM (${CONNECTIONS} WHERE c.access_digest IS NOT NULL AND c.refresh_expires_at > ?) LIMIT 1`, now)).length > 0;
  }

  /** Which of `userIds` have a live AI app connected, the only ones anything is kept for. */
  async withConnections(userIds: string[], now: string): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.db.all<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM (${CONNECTIONS} WHERE c.access_digest IS NOT NULL AND c.refresh_expires_at > ? AND c.user_id IN (SELECT value FROM json_each(?)))`,
      now,
      JSON.stringify(userIds),
    );
    return new Set(rows.map((row) => row.user_id));
  }

  /** Who owns each of `ids`, and whether each is a partner, by id. */
  async identities(ids: string[]): Promise<Map<string, { ownerId: string | null; partner: boolean }>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.all<{ id: string; owner_id: string | null; partner: number }>(`SELECT id, owner_id, partner FROM users WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify([...new Set(ids)]));
    return new Map(rows.map((row) => [row.id, { ownerId: row.owner_id, partner: row.partner === 1 }]));
  }

  /** Whether `userId` is an agent or a bot, which no event of the Agents tab should loop through unbounded. */
  async isMachine(userId: string): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM users WHERE id = ? AND (owner_id IS NOT NULL OR role = 2)`, userId)).length > 0;
  }

  /** Keeps the events, each numbered in its recipient's own count. */
  async insert(events: NewEvent[]): Promise<void> {
    await this.db.batch(
      events.flatMap((e) => [
        statement(`INSERT INTO partner_event_counters (recipient_id, last) VALUES (?, 1) ON CONFLICT (recipient_id) DO UPDATE SET last = last + 1`, e.recipientId),
        statement(
          `INSERT OR IGNORE INTO partner_events (rseq, event_id, recipient_id, name, pair, room_id, thread_id, message_id, sender_id, created_at, followed)
           SELECT last, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM partner_event_counters WHERE recipient_id = ?`,
          ...[e.eventId, e.recipientId, e.name, e.pair, e.roomId, e.threadId, e.messageId, e.senderId, e.createdAt, e.followed ? 1 : 0, e.recipientId],
        ),
      ]),
    );
  }

  /** When the log was last pruned, in milliseconds, or 0. */
  async prunedAt(): Promise<number> {
    const [row] = await this.db.all<{ value: number }>(`SELECT value FROM partner_event_state WHERE key = 'pruned_at'`);
    return row?.value ?? 0;
  }

  /**
   * Forgets what is older than a week, remembering for each recipient how far, so a cursor from before it
   * is told it was truncated, and the addresses nobody subscribes to any more.
   */
  async prune(now: number): Promise<void> {
    const cutoff = new Date(now - RETENTION_MS).toISOString();
    await this.db.batch([
      statement(
        `UPDATE partner_event_counters SET floor = max(floor, coalesce((SELECT max(rseq) FROM partner_events AS e WHERE e.recipient_id = partner_event_counters.recipient_id AND e.created_at < ?), 0))`,
        cutoff,
      ),
      statement(`DELETE FROM partner_events WHERE created_at < ?`, cutoff),
      statement(
        `DELETE FROM partner_event_endpoints WHERE verified_at < ? AND NOT EXISTS (SELECT 1 FROM partner_event_subscriptions AS s WHERE s.principal_id = partner_event_endpoints.principal_id AND s.url = partner_event_endpoints.url)`,
        new Date(now - 24 * 60 * 60 * 1000).toISOString(),
      ),
      statement(`INSERT INTO partner_event_state (key, value) VALUES ('pruned_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, now),
    ]);
  }

  /** The newest event `recipientId` has forgotten. */
  async floor(recipientId: string): Promise<number> {
    const [row] = await this.db.all<{ floor: number }>(`SELECT floor FROM partner_event_counters WHERE recipient_id = ?`, recipientId);
    return row?.floor ?? 0;
  }

  /** `recipientId`'s newest event: where "from now" is. */
  async newest(recipientId: string): Promise<number> {
    const [row] = await this.db.all<{ last: number }>(`SELECT last FROM partner_event_counters WHERE recipient_id = ?`, recipientId);
    return row?.last ?? 0;
  }

  /** The newest of `recipientId`'s events from before the time `cutoff` (ISO), or 0: a cursor that replays no more than that far back. */
  async seqBefore(recipientId: string, cutoff: string): Promise<number> {
    const [row] = await this.db.all<{ rseq: number | null }>(`SELECT max(rseq) AS rseq FROM partner_events WHERE recipient_id = ? AND created_at < ?`, recipientId, cutoff);
    return row?.rseq ?? 0;
  }

  /** The events after `rseq` for `recipientId` of `name`, for `pair` if one is given, oldest first. */
  async after(recipientId: string, name: EventName, pair: string | null, rseq: number, limit: number): Promise<EventRow[]> {
    return this.db.all<EventRow>(
      `SELECT * FROM partner_events WHERE rseq > ? AND ${MATCH} ORDER BY rseq LIMIT ?`,
      rseq,
      recipientId,
      name,
      pair,
      pair,
      limit,
    );
  }

  /** The live connection `id` of `userId`'s: its scopes as words, or null once it, or its person, is gone. */
  async liveScopes(connectionId: string, userId: string, now: string): Promise<string[] | null> {
    const [row] = await this.db.all<{ scope: string }>(LIVE_CONNECTION, connectionId, userId, now);
    return row ? row.scope.split(" ").filter((scope) => scope !== "") : null;
  }

  async endpointVerified(principalId: string, url: string): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM partner_event_endpoints WHERE principal_id = ? AND url = ?`, principalId, url)).length > 0;
  }

  async verifyEndpoint(principalId: string, url: string, now: string): Promise<void> {
    await this.db.run(`INSERT OR REPLACE INTO partner_event_endpoints (principal_id, url, verified_at) VALUES (?, ?, ?)`, principalId, url, now);
  }

  async subscriptionsOf(principalId: string): Promise<SubscriptionRow[]> {
    return this.db.all<SubscriptionRow>(`SELECT * FROM partner_event_subscriptions WHERE principal_id = ?`, principalId);
  }

  async subscription(principalId: string, url: string, name: string, args: string): Promise<SubscriptionRow | null> {
    const [row] = await this.db.all<SubscriptionRow>(`SELECT * FROM partner_event_subscriptions WHERE principal_id = ? AND url = ? AND name = ? AND arguments = ?`, principalId, url, name, args);
    return row ?? null;
  }

  async subscriptionById(id: string): Promise<SubscriptionRow | null> {
    const [row] = await this.db.all<SubscriptionRow>(`SELECT * FROM partner_event_subscriptions WHERE id = ?`, id);
    return row ?? null;
  }

  /** Creates the subscription, or, for the same principal, address, event and arguments, renews it with the new secret and connection, keeping its cursor. */
  async upsertSubscription(row: Omit<SubscriptionRow, "attempts" | "next_attempt_at" | "gap" | "drops" | "failed_since" | "last_error" | "last_delivery_at" | "active"> & { created_at: string }): Promise<void> {
    await this.db.run(
      `INSERT INTO partner_event_subscriptions (id, principal_id, connection_id, url, name, arguments, pair, sealed_secret, cursor, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (principal_id, url, name, arguments) DO UPDATE SET connection_id = excluded.connection_id, sealed_secret = excluded.sealed_secret,
         expires_at = excluded.expires_at, active = 1, attempts = 0, next_attempt_at = NULL, drops = 0, failed_since = NULL, last_error = NULL`,
      ...[row.id, row.principal_id, row.connection_id, row.url, row.name, row.arguments, row.pair, row.sealed_secret, row.cursor, row.expires_at, row.created_at],
    );
  }

  async deleteSubscription(id: string): Promise<void> {
    await this.db.run(`DELETE FROM partner_event_subscriptions WHERE id = ?`, id);
  }

  async deleteExpired(now: string): Promise<void> {
    await this.db.run(`DELETE FROM partner_event_subscriptions WHERE expires_at <= ?`, now);
  }

  /** Whether any of these people has a subscription delivering. */
  async anyDelivering(principalIds: string[]): Promise<boolean> {
    if (principalIds.length === 0) return false;
    return (await this.db.all(`SELECT 1 FROM partner_event_subscriptions WHERE active = 1 AND principal_id IN (SELECT value FROM json_each(?)) LIMIT 1`, JSON.stringify(principalIds))).length > 0;
  }

  /** The subscriptions with events waiting that are due at `now` (milliseconds), oldest wait first. */
  async due(now: number, limit: number): Promise<SubscriptionRow[]> {
    return this.db.all<SubscriptionRow>(
      `SELECT s.* FROM partner_event_subscriptions AS s WHERE s.active = 1 AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= ?) AND ${SUBSCRIPTION_PENDING}
       ORDER BY coalesce(s.next_attempt_at, 0), s.id LIMIT ?`,
      now,
      limit,
    );
  }

  /** When the next waiting delivery is due (milliseconds), or null when nothing waits. */
  async nextDue(now: number): Promise<number | null> {
    const [row] = await this.db.all<{ at: number | null }>(
      `SELECT min(coalesce(s.next_attempt_at, ?)) AS at FROM partner_event_subscriptions AS s WHERE s.active = 1 AND ${SUBSCRIPTION_PENDING}`,
      now,
    );
    return row?.at ?? null;
  }

  async settle(id: string, change: Partial<Pick<SubscriptionRow, "cursor" | "attempts" | "next_attempt_at" | "gap" | "drops" | "failed_since" | "last_error" | "last_delivery_at" | "active">>): Promise<void> {
    const entries = Object.entries(change);
    if (entries.length === 0) return;
    await this.db.run(`UPDATE partner_event_subscriptions SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`, ...entries.map(([, value]) => value as string | number | null), id);
  }
}
