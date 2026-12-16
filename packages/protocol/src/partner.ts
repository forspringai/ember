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
