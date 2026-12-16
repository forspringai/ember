import { statement, type Db } from "../../db";
import { ACTIVE } from "../../workspace-store";
import { RETENTION_MS, type EventName, type EventOccurrence } from "./types";

// What the log of events and the webhook subscriptions keep (migrations/0101_partner_events.sql).

export interface EventRow {
  seq: number;
  event_id: string;
  recipient_id: string;
  name: EventName;
  pair: string | null;
  room_id: string;
  thread_id: string | null;
  message_id: string;
  sender_id: string;
  sender_name: string;
  room_name: string | null;
  preview: string;
  created_at: string;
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
  senderName: string;
  roomName: string | null;
  preview: string;
  createdAt: string;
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

/** The event as an app is shown it. */
export const occurrenceOf = (row: EventRow): EventOccurrence => ({
  eventId: row.event_id,
  name: row.name,
  timestamp: row.created_at,
  data: {
    room: { id: row.room_id, name: row.room_name },
    thread: row.thread_id,
    sender: { id: row.sender_id, name: row.sender_name },
    messageId: row.message_id,
    preview: row.preview,
    ...(row.pair !== null && { pair: row.pair }),
  },
  cursor: cursorOf(row.seq),
});

/** What matches an event to a subscription's or poll's name and pair: ?-numbered by `first`. */
const MATCH = `recipient_id = ? AND name = ? AND (? IS NULL OR pair = ?)`;

const SUBSCRIPTION_PENDING = `EXISTS (SELECT 1 FROM partner_events AS e WHERE e.recipient_id = s.principal_id AND e.name = s.name AND e.seq > s.cursor AND (s.pair IS NULL OR e.pair = s.pair))`;

/** A connection as it still is: its scopes, while its person is active and its tokens haven't expired. */
const LIVE_CONNECTION = `SELECT c.scope FROM outside_connections AS c JOIN users ON users.id = c.user_id AND users.status = ${ACTIVE} AND users.guest = 0
  WHERE c.id = ? AND c.user_id = ? AND c.access_digest IS NOT NULL AND c.refresh_expires_at > ?`;

export class EventStore {
  constructor(private readonly db: Db) {}

  async roomOf(roomId: string): Promise<{ kind: string; name: string | null } | null> {
    const [row] = await this.db.all<{ kind: string; name: string | null }>(`SELECT kind, name FROM rooms WHERE id = ?`, roomId);
    return row ?? null;
  }

  /** Whether any AI app is connected at all: with none, nothing is kept for anyone, and a message costs this one query. */
  async anyConnection(): Promise<boolean> {
    return (await this.db.all(`SELECT 1 FROM outside_connections WHERE access_digest IS NOT NULL LIMIT 1`)).length > 0;
  }

  async userName(userId: string): Promise<string | null> {
    const [row] = await this.db.all<{ name: string }>(`SELECT name FROM users WHERE id = ?`, userId);
    return row?.name ?? null;
  }

  /** Which of `userIds` have an AI app connected, the only ones anything is kept for. */
  async withConnections(userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.db.all<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM outside_connections WHERE access_digest IS NOT NULL AND user_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(userIds),
    );
    return new Set(rows.map((row) => row.user_id));
  }

  async insert(events: NewEvent[]): Promise<void> {
    await this.db.batch(
      events.map((e) =>
        statement(
          `INSERT OR IGNORE INTO partner_events (event_id, recipient_id, name, pair, room_id, thread_id, message_id, sender_id, sender_name, room_name, preview, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ...[e.eventId, e.recipientId, e.name, e.pair, e.roomId, e.threadId, e.messageId, e.senderId, e.senderName, e.roomName, e.preview, e.createdAt],
        ),
      ),
    );
  }

  /** Forgets what is older than a week, remembering how far, so a cursor from before it is told it was truncated. */
  async prune(now: number): Promise<void> {
    const cutoff = new Date(now - RETENTION_MS).toISOString();
    await this.db.batch([
      statement(`UPDATE partner_event_state SET value = max(value, coalesce((SELECT max(seq) FROM partner_events WHERE created_at < ?), 0)) WHERE key = 'floor'`, cutoff),
      statement(`DELETE FROM partner_events WHERE created_at < ?`, cutoff),
    ]);
  }

  async floor(): Promise<number> {
    const [row] = await this.db.all<{ value: number }>(`SELECT value FROM partner_event_state WHERE key = 'floor'`);
    return row?.value ?? 0;
  }

  /** The newest seq: where "from now" is. */
  async newest(): Promise<number> {
    const [row] = await this.db.all<{ seq: number | null }>(`SELECT max(seq) AS seq FROM partner_events`);
    return row?.seq ?? 0;
  }

  /** The first seq at or after the time `cutoff` (ISO), minus one: a cursor that replays no more than that far back. */
  async seqBefore(cutoff: string): Promise<number> {
    const [row] = await this.db.all<{ seq: number | null }>(`SELECT max(seq) AS seq FROM partner_events WHERE created_at < ?`, cutoff);
    return row?.seq ?? 0;
  }

  /** The events after `seq` for `recipientId` of `name`, for `pair` if one is given, oldest first. */
  async after(recipientId: string, name: EventName, pair: string | null, seq: number, limit: number): Promise<EventRow[]> {
    return this.db.all<EventRow>(
      `SELECT * FROM partner_events WHERE seq > ? AND ${MATCH} ORDER BY seq LIMIT ?`,
      seq,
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
