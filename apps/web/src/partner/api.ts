import type { Invited } from "@ember/protocol";
import type { OwnedAccount, PairAgent, PairView, PartnerPerson, ThreadFollow } from "@ember/protocol/partner";

// The partner layer's requests (docs/forspring-layer.md), plain fetches of its own so the layer
// stays out of Ember's `lib/api.ts`.

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...init, headers: init.body ? { "Content-Type": "application/json" } : undefined });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

/** The accounts that belong to people: all of them for an administrator, and otherwise the signed-in person's own. */
export async function ownedAccounts(): Promise<OwnedAccount[]> {
  return (await call<{ accounts?: OwnedAccount[] }>("/api/partner/accounts")).accounts ?? [];
}

/** The people an administrator can make partners, each with whether they are one. */
export async function partnerPeople(): Promise<PartnerPerson[]> {
  return (await call<{ people?: PartnerPerson[] }>("/api/partner/people")).people ?? [];
}

/** Makes someone a partner, or an ordinary member again. */
export async function setPartner(userId: string, partner: boolean): Promise<void> {
  await call(`/api/partner/people/${encodeURIComponent(userId)}`, { method: "PUT", body: JSON.stringify({ partner }) });
}

/** Invites the addresses as partners. */
export function invitePartners(emailAddresses: string[]): Promise<Invited> {
  return call<Invited>("/api/partner/invitations", { method: "POST", body: JSON.stringify({ emailAddresses }) });
}

/** Makes an account that belongs to `ownerId`. */
export async function createAccount(name: string, ownerId: string): Promise<OwnedAccount> {
  return (await call<{ account: OwnedAccount }>("/api/partner/accounts", { method: "POST", body: JSON.stringify({ name, ownerId }) })).account;
}

/** The pairs of rooms the signed-in person is in, or all of them for an administrator. */
export async function pairs(): Promise<PairView[]> {
  return (await call<{ pairs?: PairView[] }>("/api/partner/pairs")).pairs ?? [];
}

/** Makes a pair of a People room and its Agents tab, with `memberIds` and their agents in it. */
export async function createPair(name: string, memberIds: string[], agentIds: string[]): Promise<PairView> {
  return (await call<{ pair: PairView }>("/api/partner/pairs", { method: "POST", body: JSON.stringify({ name, memberIds, agentIds }) })).pair;
}

/** The agents `pairId` could take: all of its people's for an administrator, otherwise the signed-in person's own. */
export async function pairAgents(pairId: string): Promise<PairAgent[]> {
  return (await call<{ agents?: PairAgent[] }>(`/api/partner/pairs/${encodeURIComponent(pairId)}/agents`)).agents ?? [];
}

/** Picks an agent for a pair, or takes it out again. */
export async function pickAgent(pairId: string, agentId: string, picked: boolean): Promise<void> {
  await call(`/api/partner/pairs/${encodeURIComponent(pairId)}/agents/${encodeURIComponent(agentId)}`, { method: "PUT", body: JSON.stringify({ picked }) });
}

/** Sets whether anyone's messages, and not only their owner's, wake the agents following a thread. */
export async function setFollowEveryone(roomId: string, threadId: string, everyone: boolean): Promise<void> {
  await call(`/api/partner/follows/${encodeURIComponent(roomId)}/${encodeURIComponent(threadId)}`, { method: "PUT", body: JSON.stringify({ everyone }) });
}

/** Unlinks a pair: its two rooms stay, as ordinary rooms. */
export async function unlinkPair(pairId: string): Promise<void> {
  await call(`/api/partner/pairs/${encodeURIComponent(pairId)}`, { method: "DELETE" });
}

/** The agents that follow a thread of a People room. */
export async function threadFollows(roomId: string, threadId: string): Promise<ThreadFollow[]> {
  return (await call<{ follows?: ThreadFollow[] }>(`/api/partner/follows/${encodeURIComponent(roomId)}/${encodeURIComponent(threadId)}`)).follows ?? [];
}

/** Stops the signed-in person's agents following a thread (all of them, for an administrator). */
export async function stopFollowing(roomId: string, threadId: string): Promise<number> {
  return (await call<{ stopped?: number }>(`/api/partner/follows/${encodeURIComponent(roomId)}/${encodeURIComponent(threadId)}`, { method: "DELETE" })).stopped ?? 0;
}
