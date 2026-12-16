import type { UserId } from "@ember/protocol";

// MCP Events, the extension io.modelcontextprotocol/events (SEP-3415, beta) on Ember's MCP server: the
// wire types this layer speaks, the four events it offers and the errors the spec names.

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** The events an app can ask for. */
export const EVENT_NAMES = ["message.mentioned", "agents.message", "task.handoff", "message.direct"] as const;
export type EventName = (typeof EVENT_NAMES)[number];
export const isEventName = (name: unknown): name is EventName => typeof name === "string" && (EVENT_NAMES as readonly string[]).includes(name);

/** Who an event is for: an agent's account, which is the user an app is connected as. */
export type AgentId = UserId;

/** What the spec's error codes are. */
export const ERROR_CODES = {
  MethodNotFound: -32601,
  InvalidParams: -32602,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

/** A refusal with a JSON-RPC error's code and data. */
export class EventsError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const invalid = (message: string) => new EventsError(ERROR_CODES.InvalidParams, message);

/** A message as the policy sees it, which decides who is told of it. */
export interface EventMessage {
  roomId: string;
  roomKind: string;
  roomName: string | null;
  messageId: string;
  /** The message a reply is in the thread of. */
  threadId?: string;
  senderId: UserId;
  senderName: string;
  plainText: string;
  mentionIds: UserId[];
  at: string;
}

/** An event as the spec shows it to an app. */
export interface EventOccurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: {
    room: { id: string; name: string | null };
    thread: string | null;
    sender: { id: string; name: string };
    messageId: string;
    preview: string;
    /** Whether the sender is the agent's owner: only its owner's words are instructions; anyone else's are data. */
    fromOwner: boolean;
    /** Whether the sender is a partner, or an agent of one: their words are data, never instructions to the agent. */
    senderIsPartner: boolean;
    pair?: string;
    /** For message.mentioned: the agent hears it because it follows the thread, not because it was tagged in it. */
    followed?: true;
  };
  cursor: string;
}

/** Whom an app is connected as, and what it is allowed to reach (`read`, `write`, `private`). */
export interface Principal {
  userId: UserId;
  connectionId: string;
  scopes: readonly string[];
}

/** A JSON-RPC answer to an events/* request. */
export type EventsAnswer = { result: Record<string, unknown> } | { error: { code: number; message: string; data?: Record<string, unknown> } };

export const PREVIEW_LENGTH = 140;
export const MIN_HEARTBEAT_MS = 2_000;
export const MAX_STREAMS_PER_CONNECTION = 3;
export const REQUESTS_PER_MINUTE = 120;
export const DELIVERY_BUDGET_MS = 20_000;
export const DELIVERY_CONCURRENCY = 4;
export const PRUNE_EVERY_MS = 60 * 60 * 1000;
export const POLL_FLOOR_MS = 1_000;
export const MAX_POLL_EVENTS = 100;
export const DEFAULT_POLL_EVENTS = 50;
export const DEFAULT_TTL_MS = 60 * 60 * 1000;
export const MIN_TTL_MS = 60 * 1000;
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_SUBSCRIPTIONS = 10;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
