import { checkHost, isHostName, resolveOverHttps } from "../../unfurl/guard";
import { EventsError, ERROR_CODES, invalid } from "./types";

// Where a webhook may be delivered to: a public https address, as the spec asks. The shape is checked at
// once (`webhookUrl`), then the name is resolved and every address it has must be public
// (`checkWebhookHost`, Ember's own guard for unfurling), which runs at subscribing and before each
// delivery. Redirects are never followed (see delivery.ts), and the Worker's `global_fetch_strictly_public`
// flag has the runtime refuse a private address as well.

export const MAX_URL_LENGTH = 2048;
const INTERNAL_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa", ".lan", ".intranet", ".corp"];

/** `raw` as a webhook address, or an InvalidParams error that says why not. */
export function webhookUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.length > MAX_URL_LENGTH) throw invalid("delivery.url must be an https address");
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:") throw invalid("delivery.url must be an https address");
  if (url.username !== "" || url.password !== "") throw invalid("delivery.url must not carry a user name or password");
  if (url.hash !== "") throw invalid("delivery.url must not have a fragment");
  if (url.port !== "") throw invalid("delivery.url must use the standard https port");
  const host = url.hostname.replace(/\.$/, "").toLowerCase();
  if (!isHostName(host)) throw invalid("delivery.url must name a public host, not an IP address");
  if (!host.includes(".") || host === "localhost" || INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) throw invalid("delivery.url must name a public host");
  return url;
}

/** Throws unless `host` resolves, and only to public addresses. `lookup` is what resolves a name. */
export async function checkWebhookHost(host: string, lookup: (host: string) => Promise<string[]> = (name) => resolveOverHttps(name, (request) => fetch(request))): Promise<void> {
  try {
    await checkHost(host, lookup);
  } catch (error) {
    const message = error instanceof Error ? error.message.replace(/ via .*/, "") : "delivery.url does not resolve to a public address";
    // A name that would not resolve may resolve later; one that resolved to a private address is refused for good.
    throw new EventsError(ERROR_CODES.InvalidParams, message, { reason: message.startsWith("Host could not be resolved") ? "unresolved" : "not_public" });
  }
}
