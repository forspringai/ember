// What the partner layer says between the Worker and its pages (docs/forspring-layer.md): the partner
// role, and the accounts that belong to a person, which an AI app connects as through Outside AI.

import type { UserId } from "./index";

/** The person an account belongs to. */
export interface AccountOwner {
  id: UserId;
  name: string;
}

/** An account that belongs to a person, as its owner and administrators list it. */
export interface OwnedAccount {
  id: UserId;
  name: string;
  owner: AccountOwner;
  /** Whether it's kept apart as a partner is, which it is exactly when its owner is. */
  partner: boolean;
}

/** Someone as the partner card lists them to administrators: whether they are a partner. */
export interface PartnerPerson {
  id: UserId;
  name: string;
  partner: boolean;
}

/** An AI app connected as an account that belongs to a person, as its owner lists it. */
export interface AccountConnection {
  id: string;
  clientName: string;
  createdAt: string;
  usedAt: string | null;
}

/** The longest name an owned account takes. */
export const MAX_OWNED_ACCOUNT_NAME_LENGTH = 100;

/** What `PUT /api/partner/people/<id>` sets: whether someone is a partner. */
export interface PartnerChange {
  partner: boolean;
}

/** What `POST /api/partner/invitations` takes: the addresses to invite, as partners. */
export interface PartnerInvitationRequest {
  emailAddresses: string[];
}

/** What `POST /api/partner/accounts` takes: a name, and the person it belongs to. */
export interface OwnedAccountRequest {
  name: string;
  ownerId: UserId;
}

const isObject = (data: unknown): data is Record<string, unknown> => typeof data === "object" && data !== null && !Array.isArray(data);

/** An untrusted `PartnerChange`, or null unless it says exactly whether, as a boolean. */
export function parsePartnerChange(data: unknown): PartnerChange | null {
  return isObject(data) && typeof data.partner === "boolean" ? { partner: data.partner } : null;
}

/** An untrusted `PartnerInvitationRequest`, or null unless it lists at least one address, as text. */
export function parsePartnerInvitationRequest(data: unknown): PartnerInvitationRequest | null {
  if (!isObject(data) || !Array.isArray(data.emailAddresses) || data.emailAddresses.length === 0) return null;
  const emailAddresses = data.emailAddresses.filter((address): address is string => typeof address === "string" && address.trim() !== "").map((address) => address.trim());
  return emailAddresses.length === data.emailAddresses.length ? { emailAddresses } : null;
}

/** An untrusted `OwnedAccountRequest`, or null unless it has a name of a sensible length and an owner's id. */
export function parseOwnedAccountRequest(data: unknown): OwnedAccountRequest | null {
  if (!isObject(data) || typeof data.name !== "string" || typeof data.ownerId !== "string") return null;
  const name = data.name.trim();
  return name === "" || name.length > MAX_OWNED_ACCOUNT_NAME_LENGTH || data.ownerId === "" ? null : { name, ownerId: data.ownerId };
}

/** What `PUT /api/partner/accounts/<id>` takes: a new name and/or username for an account that belongs to a person (username "" removes it). */
export interface OwnedAccountRename {
  name?: string;
  username?: string;
}

/** An untrusted `OwnedAccountRename`, or null unless it changes at least one thing and each is text of a sensible length. */
export function parseOwnedAccountRename(data: unknown): OwnedAccountRename | null {
  if (!isObject(data)) return null;
  const out: OwnedAccountRename = {};
  if (data.name !== undefined) {
    if (typeof data.name !== "string") return null;
    const name = data.name.trim();
    if (name === "" || name.length > MAX_OWNED_ACCOUNT_NAME_LENGTH) return null;
    out.name = name;
  }
  if (data.username !== undefined) {
    if (typeof data.username !== "string" || data.username.length > 64) return null;
    out.username = data.username;
  }
  return out.name === undefined && out.username === undefined ? null : out;
}

// Paired rooms (docs/forspring-layer.md): a joint People room with a companion Agents room.

/** A pair of rooms: the People room, and the Agents tab beside it. Its id is the Agents room's. */
export interface PairView {
  id: string;
  name: string;
  peopleRoomId: string;
  agentsRoomId: string;
}

/** What `POST /api/partner/pairs` takes: the pair's name, and the people (not agents) in its People room. */
export interface PairRequest {
  name: string;
  memberIds: UserId[];
  /** The agents to put in it: only agents of the people in it, and only ones that may be in no other pair with a partner who shares no room with these. */
  agentIds: UserId[];
}

/** An agent a pair could take, with whether it was picked for it. */
export interface PairAgent {
  id: UserId;
  name: string;
  owner: AccountOwner;
  picked: boolean;
}

/** An agent that follows a thread of a People room, as the thread shows it. */
export interface ThreadFollow {
  agent: AccountOwner;
  owner: AccountOwner;
  /** Whether it still follows: false once it was stopped, or the thread went quiet. */
  following: boolean;
  /** Whether anyone's messages wake it (the owner chose that), and not only its owner's. */
  everyone: boolean;
  lastActivityAt: string;
}

/** The longest name a pair takes (its Agents room adds " · agents"). */
export const MAX_PAIR_NAME_LENGTH = 80;

/** An untrusted `PairRequest`, or null unless it has a name of a sensible length and at least one person. */
export function parsePairRequest(data: unknown): PairRequest | null {
  if (!isObject(data) || typeof data.name !== "string" || !Array.isArray(data.memberIds)) return null;
  const name = data.name.trim();
  const memberIds = data.memberIds.filter((id): id is string => typeof id === "string" && id !== "");
  const agents = data.agentIds === undefined ? [] : data.agentIds;
  if (!Array.isArray(agents) || agents.length > 90 || agents.some((id) => typeof id !== "string" || id === "")) return null;
  if (name === "" || name.length > MAX_PAIR_NAME_LENGTH || memberIds.length === 0 || memberIds.length !== data.memberIds.length || memberIds.length > 90) return null;
  return { name, memberIds: [...new Set(memberIds)], agentIds: [...new Set(agents as string[])] };
}
