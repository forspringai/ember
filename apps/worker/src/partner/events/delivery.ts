import { signWebhook, sameText } from "./webhook-signing";
import { EventsError } from "./types";
import { checkWebhookHost } from "./webhook-url";

// Sending one signed webhook: Standard Webhooks headers, the address checked first, no redirects, a
// deadline and what came of it as the spec's categories name it.

export const DELIVERY_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 4096;

export type DeliveryOutcome =
  | { ok: true; body: string }
  | { ok: false; retry: boolean; error: "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed"; status?: number };

export interface Webhook {
  url: string;
  secret: string;
  subscriptionId: string;
  /** Unique for each message, and the same for each try of it. */
  id: string;
  body: string;
}

/** POSTs `body` signed with `secret`. Not retried on 410 and 413, as the spec says; a redirect is a failure, not followed. */
export async function postSigned({ url, secret, subscriptionId, id, body }: Webhook): Promise<DeliveryOutcome> {
  const target = new URL(url);
  try {
    await checkWebhookHost(target.hostname.replace(/\.$/, ""));
  } catch (error) {
    // Only a name that resolved to a private address is final: a resolver that failed to answer is tried again.
    return { ok: false, retry: error instanceof EventsError && error.data?.reason === "unresolved", error: "connection_refused" };
  }
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const response = await fetch(target, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Ember-Events",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(secret, id, timestamp, body),
        "X-MCP-Subscription-Id": subscriptionId,
      },
      body,
    });
    const answer = await smallText(response);
    if (response.status >= 200 && response.status < 300) return { ok: true, body: answer };
    if (response.status === 410 || response.status === 413) return { ok: false, retry: false, error: "http_4xx", status: response.status };
    return { ok: false, retry: true, error: response.status >= 500 ? "http_5xx" : "http_4xx", status: response.status };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { ok: false, retry: true, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : /tls|ssl|certificate/i.test(String(error)) ? "tls_error" : "connection_refused" };
  }
}

/** Up to a few KB of the answer, which is all the handshake reads. */
async function smallText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (size > MAX_ANSWER_BYTES) break;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text.slice(0, MAX_ANSWER_BYTES);
}

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
export const randomId = (prefix: string, bytes = 12) => `${prefix}_${randomHex(bytes)}`;

/** The challenge the endpoint is asked to echo, before delivery begins. */
export async function challengeEndpoint(url: string, secret: string, subscriptionId: string): Promise<boolean> {
  const challenge = randomHex(16);
  const outcome = await postSigned({ url, secret, subscriptionId, id: randomId("msg_verification"), body: JSON.stringify({ type: "verification", challenge }) });
  if (!outcome.ok) return false;
  try {
    const answered = (JSON.parse(outcome.body) as { challenge?: unknown }).challenge;
    return typeof answered === "string" && sameText(answered, challenge);
  } catch {
    return false;
  }
}
