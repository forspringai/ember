// Standard Webhooks (https://www.standardwebhooks.com): what MCP Events signs each delivery with. The
// signature is `v1,` and the Base64 of HMAC-SHA256 over `<webhook-id>.<webhook-timestamp>.<body>`, keyed
// with the bytes the subscriber's `whsec_` secret holds in Base64.

export const SECRET_PREFIX = "whsec_";
const MIN_SECRET_BYTES = 24;
const MAX_SECRET_BYTES = 64;
/** How far a delivery's timestamp may be from now before a receiver refuses it. */
export const TOLERANCE_SECONDS = 5 * 60;

const encoder = new TextEncoder();

const bytesOfBase64 = (text: string): Uint8Array | null => {
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
};

const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** The key bytes of a secret the spec accepts (`whsec_`, then Base64 of 24 to 64 bytes), or null. */
export function secretKey(secret: unknown): Uint8Array | null {
  if (typeof secret !== "string" || !secret.startsWith(SECRET_PREFIX)) return null;
  const key = bytesOfBase64(secret.slice(SECRET_PREFIX.length));
  return key && key.length >= MIN_SECRET_BYTES && key.length <= MAX_SECRET_BYTES ? key : null;
}

async function hmac(key: Uint8Array, content: string): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(content)));
}

/** The `webhook-signature` header for a delivery. */
export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = secretKey(secret);
  if (!key) throw new Error("not a webhook secret");
  return `v1,${base64Of(await hmac(key, `${id}.${timestamp}.${body}`))}`;
}

/** Whether two strings are equal, taking as long whichever place they first differ. */
export function sameText(a: string, b: string): boolean {
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  let different = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) different |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return different === 0;
}

/**
 * Whether a delivery's headers sign `body` with `secret` and its timestamp is within five minutes of
 * `now` (seconds): what a receiver does first. A header may carry several space-separated signatures, as
 * while a secret is replaced.
 */
export async function verifyWebhook(secret: string, headers: { id: string | null; timestamp: string | null; signature: string | null }, body: string, now = Date.now() / 1000): Promise<boolean> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const expected = await signWebhook(secret, id, Number(timestamp), body);
  return signature.split(" ").some((given) => sameText(given, expected));
}
