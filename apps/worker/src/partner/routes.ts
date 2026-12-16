import { parseOwnedAccountRename, parseOwnedAccountRequest, parsePairRequest, parsePartnerChange, parsePartnerInvitationRequest } from "@ember/protocol/partner";
import { credentialsOf } from "../auth";
import { jsonBodyOf } from "../bodies";
import type { Env } from "../env";
import { invite } from "../invitations";
import { workspace } from "../workspace";
import type { PartnerAnswer, PartnerCall } from "./layer";

// The partner layer's HTTP routes (docs/forspring-layer.md), which the Worker's router asks once,
// before its own: `/api/partner/...`. Each hands one call to the Workspace, which checks who's asking.

const problem = (status: number, message: string) => Response.json({ error: message }, { status });
const PRIVATE = { "Cache-Control": "no-store" };

/** What each way a call can be refused says, and its status. */
const REFUSALS: Record<Extract<PartnerAnswer, { ok: false }>["error"], [number, string]> = {
  forbidden: [403, "Only administrators can do that"],
  "not found": [404, "Not found"],
  "own role": [403, "Administrators can't change their own role"],
  bot: [403, "Bots can't be partners"],
  "invite instead": [409, "Someone who is a member already can't be made a partner. Invite them as a partner instead"],
  "name refused": [422, "That name can't be used"],
  "username refused": [422, "That username can't be used: it is taken, reserved or not a username"],
  "not a person": [422, "That has to be a person with an account of their own"],
  "pair refused": [409, "Those people can't be put together in one room"],
  "agent refused": [409, "That agent can't be in that pair: it isn't its owner's, its owner isn't in the pair, or it is in a pair with a partner who shares no room with these people"],
};

/** Makes `call` as whoever the request signs in, answering what the layer does. */
async function ask(request: Request, env: Env, call: PartnerCall): Promise<Response> {
  const credentials = await credentialsOf(request, env);
  const answered = credentials && (await workspace(env).partnerCall(credentials, call));
  if (!answered) return problem(401, "Not signed in");
  if (!answered.ok) return problem(...REFUSALS[answered.error]);
  const { ok: _, ...rest } = answered;
  return Response.json(rest, { headers: PRIVATE });
}

/** `POST /api/partner/invitations`, `{ emailAddresses }`: invites the addresses as partners, as `POST /api/invitations` invites members. */
async function invitePartners(request: Request, env: Env): Promise<Response> {
  const given = parsePartnerInvitationRequest(await jsonBodyOf(request.clone()));
  if (!given) return problem(422, "Give the email addresses to invite");
  // Recorded first, so that no one can join as an ordinary member between the invitation and the record.
  const recorded = await ask(request, env, { op: "invite", emailAddresses: given.emailAddresses });
  return recorded.ok ? invite(request, env) : recorded;
}

/** Runs `then` with the path segment `segment` as text, or answers 404 for malformed percent-encoding, which names nobody. */
function withSegment(segment: string, then: (text: string) => Promise<Response>): Promise<Response> {
  try {
    return then(decodeURIComponent(segment));
  } catch {
    return Promise.resolve(problem(404, "Not found"));
  }
}

/** What answers a request to the partner layer, if it's one of its routes. */
export function partnerAction(request: Request, env: Env, pathname: string): (() => Promise<Response>) | null {
  if (pathname === "/api/partner/invitations" && request.method === "POST") return () => invitePartners(request, env);
  if (pathname === "/api/partner/accounts" && request.method === "GET") return () => ask(request, env, { op: "accounts" });
  if (pathname === "/api/partner/people" && request.method === "GET") return () => ask(request, env, { op: "people" });
  if (pathname === "/api/partner/accounts" && request.method === "POST")
    return async () => {
      const given = parseOwnedAccountRequest(await jsonBodyOf(request));
      return given ? ask(request, env, { op: "create-account", ...given }) : problem(422, "Give a name and the person it belongs to");
    };
  const accountPath = pathname.match(/^\/api\/partner\/accounts\/([^/]+)$/);
  if (accountPath && request.method === "PUT")
    return async () => {
      const given = parseOwnedAccountRename(await jsonBodyOf(request));
      if (!given) return problem(422, "Give a new name or username");
      return withSegment(accountPath[1]!, (accountId) => ask(request, env, { op: "rename-account", accountId, ...given }));
    };
  const connections = pathname.match(/^\/api\/partner\/accounts\/([^/]+)\/connections$/);
  if (connections && request.method === "GET") return () => withSegment(connections[1]!, (accountId) => ask(request, env, { op: "connections", accountId }));
  const connection = pathname.match(/^\/api\/partner\/accounts\/([^/]+)\/connections\/([^/]+)$/);
  if (connection && request.method === "DELETE")
    return () => withSegment(connection[1]!, (accountId) => withSegment(connection[2]!, (connectionId) => ask(request, env, { op: "disconnect", accountId, connectionId })));
  if (pathname === "/api/partner/pairs" && request.method === "GET") return () => ask(request, env, { op: "pairs" });
  if (pathname === "/api/partner/pairs" && request.method === "POST")
    return async () => {
      const given = parsePairRequest(await jsonBodyOf(request));
      return given ? ask(request, env, { op: "pair-create", ...given }) : problem(422, "Give the pair a name and the people in it");
    };
  const pair = pathname.match(/^\/api\/partner\/pairs\/([^/]+)$/);
  if (pair && request.method === "DELETE") return () => withSegment(pair[1]!, (pairId) => ask(request, env, { op: "pair-unlink", pairId }));
  const picks = pathname.match(/^\/api\/partner\/pairs\/([^/]+)\/agents(?:\/([^/]+))?$/);
  if (picks && !picks[2] && request.method === "GET") return () => withSegment(picks[1]!, (pairId) => ask(request, env, { op: "pair-agents", pairId }));
  if (picks?.[2] && request.method === "PUT")
    return async () => {
      const given = (await jsonBodyOf(request)) as { picked?: unknown } | null;
      if (typeof given?.picked !== "boolean") return problem(422, "Say whether the agent is picked");
      const { picked } = given;
      return withSegment(picks[1]!, (pairId) => withSegment(picks[2]!, (agentId) => ask(request, env, { op: "pair-pick", pairId, agentId, picked })));
    };
  const follows = pathname.match(/^\/api\/partner\/follows\/([^/]+)\/([^/]+)$/);
  if (follows && request.method === "PUT")
    return async () => {
      const given = (await jsonBodyOf(request)) as { everyone?: unknown } | null;
      if (typeof given?.everyone !== "boolean") return problem(422, "Say whether anyone's messages wake it");
      const { everyone } = given;
      return withSegment(follows[1]!, (roomId) => withSegment(follows[2]!, (threadId) => ask(request, env, { op: "follow-mode", roomId, threadId, everyone })));
    };
  if (follows && (request.method === "GET" || request.method === "DELETE"))
    return () => withSegment(follows[1]!, (roomId) => withSegment(follows[2]!, (threadId) => ask(request, env, { op: request.method === "GET" ? "follows" : "stop-following", roomId, threadId })));
  const person = pathname.match(/^\/api\/partner\/people\/([^/]+)$/);
  if (person && request.method === "PUT")
    return async () => {
      const given = parsePartnerChange(await jsonBodyOf(request));
      return given ? withSegment(person[1]!, (userId) => ask(request, env, { op: "set-partner", userId, partner: given.partner })) : problem(422, "Say whether they're a partner");
    };
  return null;
}
