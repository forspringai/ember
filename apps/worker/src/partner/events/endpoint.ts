import type { Env } from "../../env";
import { workspace, type OutsideAccess } from "../../workspace";
import { EVENTS_EXTENSION, ERROR_CODES, type EventsAnswer } from "./types";

// MCP Events over the HTTP endpoint Ember's MCP server answers at: the JSON-RPC request is read here, the
// Workspace (which keeps the log) answers it, and events/stream is a server-sent stream that waits on the
// Workspace for what comes. Anything that is not an events/* request is left to the MCP server.

const MAX_REQUEST_BYTES = 64 * 1024;
const STREAM_LIFETIME_MS = 4 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 15_000;
const WAIT_SLICE_MS = 20_000;
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";

interface RpcRequest {
  id: string | number | null;
  method: string;
  params: Record<string, unknown>;
}

/** The events/* request `request` carries, or null for anything else, which the MCP server answers. */
async function eventsRequest(request: Request): Promise<RpcRequest | null> {
  if (request.method !== "POST" || !(request.headers.get("Content-Type") ?? "").includes("json")) return null;
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > MAX_REQUEST_BYTES) return null;
  try {
    const text = await request.clone().text();
    if (text.length > MAX_REQUEST_BYTES) return null;
    const body = JSON.parse(text) as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof body !== "object" || body === null || typeof body.method !== "string" || !body.method.startsWith("events/")) return null;
    const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
    const params = typeof body.params === "object" && body.params !== null && !Array.isArray(body.params) ? (body.params as Record<string, unknown>) : {};
    return { id, method: body.method, params };
  } catch {
    return null;
  }
}

const rpc = (id: RpcRequest["id"], answer: EventsAnswer) => ({ jsonrpc: "2.0", id, ...answer });
const json = (body: unknown) => Response.json(body, { headers: { "Cache-Control": "no-store" } });

/**
 * The answer to an events/* request of the app `access` stands for, or null when the request is for the MCP
 * server. The hook in `OutsideAi.answer` (docs/forspring-layer.md).
 */
export async function answerEvents(env: Env, request: Request, access: OutsideAccess): Promise<Response | null> {
  const asked = await eventsRequest(request);
  if (!asked) return null;
  const principal = { userId: access.userId, connectionId: access.connectionId, scopes: access.scopes };
  const events = workspace(env);
  if (asked.method !== "events/stream") {
    if (asked.method.startsWith("events/stream/")) return json(rpc(asked.id, { error: { code: ERROR_CODES.MethodNotFound, message: "Method not found" } }));
    return json(rpc(asked.id, await events.partnerEvents(principal, asked.method, asked.params)));
  }
  const opened = await events.partnerEvents(principal, "events/stream/open", asked.params);
  if ("error" in opened) return json(rpc(asked.id, opened));
  return stream(env, asked, principal, opened.result as { name: string; pair: string | null; cursor: string; truncated: boolean });
}

/** The stream: notifications as server-sent events until the app leaves, access ends, or the stream has lived its few minutes, when the app opens another from its cursor. */
function stream(env: Env, asked: RpcRequest, principal: { userId: string; connectionId: string; scopes: readonly string[] }, opened: { name: string; pair: string | null; cursor: string; truncated: boolean }): Response {
  const heartbeatMs = Math.min(Math.max(typeof asked.params.heartbeatMs === "number" ? asked.params.heartbeatMs : DEFAULT_HEARTBEAT_MS, 250), 60_000);
  const encoder = new TextEncoder();
  let stopped = false;
  const meta = { _meta: { [SUBSCRIPTION_ID]: asked.id } };
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (message: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(message)}\n\n`));
      const note = (method: string, params: Record<string, unknown>) => send({ jsonrpc: "2.0", method, params: { ...params, ...meta } });
      const end = (terminated?: { code: number; message: string; data?: Record<string, unknown> }) => {
        if (terminated) note("notifications/events/terminated", { error: terminated });
        send(rpc(asked.id, { result: { resultType: "complete", _meta: meta._meta } }));
        controller.close();
      };
      try {
        let cursor = opened.cursor;
        const until = Date.now() + STREAM_LIFETIME_MS;
        let silentSince = Date.now();
        note("notifications/events/active", { cursor, truncated: opened.truncated, heartbeatMs });
        while (!stopped && Date.now() < until) {
          const wait = Math.max(Math.min(WAIT_SLICE_MS, heartbeatMs - (Date.now() - silentSince)), 50);
          const next = await workspace(env).partnerEvents(principal, "events/stream/next", { name: opened.name, arguments: opened.pair === null ? {} : { pair: opened.pair }, cursor, waitMs: wait });
          if ("error" in next) return end(next.error);
          const { events, cursor: after } = next.result as { events: unknown[]; cursor: string };
          for (const event of events) note("notifications/events/event", event as Record<string, unknown>);
          cursor = after;
          if (events.length > 0) silentSince = Date.now();
          else if (Date.now() - silentSince >= heartbeatMs) {
            note("notifications/events/heartbeat", { cursor });
            silentSince = Date.now();
          }
        }
        if (!stopped) end();
      } catch {
        if (!stopped) controller.error(new Error("stream failed"));
      }
    },
    cancel() {
      stopped = true;
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
}

/** The capabilities with the extension added, for a server that advertises it itself. */
export function advertiseEvents(capabilities: Record<string, unknown>): Record<string, unknown> {
  const extensions = (capabilities.extensions ?? {}) as Record<string, unknown>;
  return { ...capabilities, extensions: { ...extensions, [EVENTS_EXTENSION]: {} } };
}
