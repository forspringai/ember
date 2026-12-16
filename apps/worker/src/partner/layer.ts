import { isUsername, usernameOf, type User, type UserId } from "@ember/protocol";
import type { AccountConnection, OwnedAccount, PartnerPerson } from "@ember/protocol/partner";
import { statement, type Db, type Statement } from "../db";
import { sortableId } from "../ids";
import { isPairCall, type PairAnswer, type PairCall, type PairsLayer } from "./pairs/layer";
import type { Wall } from "./wall";

// What administrators and owners ask of the partner layer (docs/forspring-layer.md): making someone a
// partner, inviting people as partners, and accounts that belong to a person. The Workspace answers one
// call (`partnerCall`) by handing it to `answer`, so the layer's whole API lives here, beside the wall.

/** What a call is, as the Worker sends it on to the Workspace. */
export type PartnerCall =
  | { op: "set-partner"; userId: UserId; partner: boolean }
  | { op: "invite"; emailAddresses: string[] }
  | { op: "create-account"; name: string; ownerId: UserId }
  | { op: "rename-account"; accountId: UserId; name?: string; username?: string }
  | { op: "accounts" }
  | { op: "people" }
  | { op: "connections"; accountId: UserId }
  | { op: "disconnect"; accountId: UserId; connectionId: string }
  | PairCall;

/** What a call answers, or why it can't. */
export type PartnerAnswer =
  | { ok: true; partner: boolean; userId: UserId }
  | { ok: true; invited: string[] }
  | { ok: true; account: OwnedAccount }
  | { ok: true; accounts: OwnedAccount[] }
  | { ok: true; people: PartnerPerson[] }
  | { ok: true; connections: AccountConnection[] }
  | { ok: true; disconnected: boolean }
  | { ok: false; error: "forbidden" | "not found" | "own role" | "bot" | "name refused" | "username refused" | "not a person" | "invite instead" }
  | PairAnswer;

/** What the Workspace lends the layer: its storage, the wall, and the few things of its own the layer needs. */
export interface LayerContext {
  db: Db;
  wall: Wall;
  /** The paired rooms (`partner/pairs`). */
  pairs: PairsLayer;
  isAdministrator(userId: UserId): Promise<boolean>;
  /** Tells everyone who is told of `userId` of them as the people directory now lists them. */
  publishPerson(userId: UserId): Promise<void>;
  /** Whether `name` is one nobody can take: an agent's, or one Blocked words keeps out. */
  nameRefused(name: string): Promise<boolean>;
  /** Whether `username` (as `usernameOf` keeps it) can't be `userId`'s: taken, reserved or an agent's. */
  usernameRefused(username: string, userId: UserId): Promise<boolean>;
}

const refused = (error: Extract<PartnerAnswer, { ok: false }>["error"]): PartnerAnswer => ({ ok: false, error });

/** The account's email address, which isn't one: nothing is ever sent to it, and no one can sign in with it. */
const addressOf = (id: UserId) => `account-${id}@owned.invalid`;

/** Puts someone in every open room, as an ordinary member is. */
const GRANT_OPEN_ROOMS = `INSERT INTO memberships (room_id, user_id, created_at, updated_at) SELECT id, ?1, ?2, ?2 FROM rooms WHERE kind = 'open' ON CONFLICT DO NOTHING`;

/** The accounts that belong to people, with the person each belongs to. */
const OWNED = `SELECT users.id, users.name, users.partner, owners.id AS owner_id, owners.name AS owner_name FROM users JOIN users AS owners ON owners.id = users.owner_id AND owners.status = 0
  WHERE users.status = 0 ORDER BY lower(users.name), users.id`;

interface OwnedRow {
  id: UserId;
  name: string;
  partner: number;
  owner_id: UserId;
  owner_name: string;
}

const accountOf = (row: OwnedRow): OwnedAccount => ({ id: row.id, name: row.name, partner: row.partner === 1, owner: { id: row.owner_id, name: row.owner_name } });

/** The accounts that belong to people, all of them, or just the ones that belong to `ownerId`. */
export async function ownedAccounts(db: Db, ownerId: UserId | null): Promise<OwnedAccount[]> {
  return (await db.all<OwnedRow>(OWNED)).filter((row) => ownerId === null || row.owner_id === ownerId).map(accountOf);
}

/** The owners of the accounts among `ids`, by the account's id, with the owner's name as it is now. */
export async function ownersOf(db: Db, ids: readonly UserId[]): Promise<Map<UserId, { id: UserId; name: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await db.all<OwnedRow>(`${OWNED.replace("ORDER BY lower(users.name), users.id", "")} AND users.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  return new Map(rows.map((row) => [row.id, { id: row.owner_id, name: row.owner_name }]));
}

/** Whether `userId` may connect an AI app as the account `accountId`: an administrator may, and so may its owner. */
export async function mayConnectAs(context: Pick<LayerContext, "db" | "isAdministrator">, userId: UserId, accountId: UserId): Promise<boolean> {
  const [row] = await context.db.all<{ owner_id: UserId }>(`SELECT owner_id FROM users WHERE id = ? AND owner_id IS NOT NULL AND status = 0 AND EXISTS (SELECT 1 FROM users AS owners WHERE owners.id = users.owner_id AND owners.status = 0)`, accountId);
  return row !== undefined && (row.owner_id === userId || (await context.isAdministrator(userId)));
}

/** Whether `emailAddress` was invited as a partner: whoever joins with it is one. */
export async function invitedAsPartner(db: Db, emailAddress: string): Promise<boolean> {
  return (await db.all(`SELECT 1 FROM partner_invitations WHERE email_address = lower(?)`, emailAddress)).length > 0;
}

/** Forgets that `emailAddress` was invited as a partner, once they've joined as one. */
export async function spendPartnerInvitation(db: Db, emailAddress: string): Promise<void> {
  await db.run(`DELETE FROM partner_invitations WHERE email_address = lower(?)`, emailAddress);
}

/**
 * For someone who joins by signing in elsewhere (SSO, Memberful): marks them a partner, before they're
 * given any room, if their address was invited as one, and spends the invitation.
 */
export const joiningAsInvitedPartner = (userId: UserId, emailAddress: string | null): Statement[] => [
  statement(`UPDATE users SET partner = 1, rooms_picked = 1 WHERE id = ?1 AND EXISTS (SELECT 1 FROM partner_invitations WHERE email_address = lower(?2))`, userId, emailAddress),
  statement(`DELETE FROM partner_invitations WHERE email_address = lower(?1) AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND partner = 1)`, emailAddress, userId),
];

/** Marks `userId`, just added as a partner, as one, in the same batch as the rest of their joining. */
export const markJoinedPartner = (userId: UserId): Statement => statement(`UPDATE users SET partner = 1, rooms_picked = 1 WHERE id = ?`, userId);

/** Answers `call` from `user`, whom the Workspace has signed in. */
export async function answer(context: LayerContext, user: User, call: PartnerCall): Promise<PartnerAnswer> {
  if (isPairCall(call)) return context.pairs.answer(user, call);
  const { db, wall } = context;
  const administrator = await context.isAdministrator(user.id);
  switch (call.op) {
    case "accounts":
      return { ok: true, accounts: await ownedAccounts(db, administrator ? null : user.id) };
    case "people": {
      if (!administrator) return refused("forbidden");
      const rows = await db.all<{ id: UserId; name: string; partner: number }>(`SELECT id, name, partner FROM users WHERE status = 0 AND role <> 2 AND guest = 0 AND owner_id IS NULL ORDER BY lower(name), id`);
      return { ok: true, people: rows.map((row) => ({ id: row.id, name: row.name, partner: row.partner === 1 })) };
    }
    case "connections":
    case "disconnect": {
      if (!(await mayConnectAs(context, user.id, call.accountId))) return refused("not found");
      if (call.op === "disconnect") {
        const [gone] = await db.all<{ id: string }>(`DELETE FROM outside_connections WHERE id = ? AND user_id = ? RETURNING id`, call.connectionId, call.accountId);
        await db.run(`DELETE FROM outside_spent_tokens WHERE connection_id NOT IN (SELECT id FROM outside_connections)`);
        return { ok: true, disconnected: gone !== undefined };
      }
      const rows = await db.all<{ id: string; client_name: string; created_at: string; used_at: string | null }>(
        `SELECT id, client_name, created_at, used_at FROM outside_connections WHERE user_id = ? AND access_digest IS NOT NULL ORDER BY created_at DESC, id DESC`,
        call.accountId,
      );
      return { ok: true, connections: rows.map((row) => ({ id: row.id, clientName: row.client_name, createdAt: row.created_at, usedAt: row.used_at })) };
    }
    case "invite": {
      if (!administrator) return refused("forbidden");
      const now = new Date().toISOString();
      const invited = [...new Set(call.emailAddresses.map((address) => address.toLowerCase()))];
      await db.batch(invited.map((address) => statement(`INSERT INTO partner_invitations (email_address, invited_by, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`, address, user.id, now)));
      return { ok: true, invited };
    }
    case "set-partner": {
      if (!administrator) return refused("forbidden");
      if (call.userId === user.id) return refused("own role");
      const [person] = await db.all<{ role: number; owner_id: UserId | null; guest: number }>(`SELECT role, owner_id, guest FROM users WHERE id = ? AND status = 0`, call.userId);
      if (!person) return refused("not found");
      if (person.role === 2) return refused("bot");
      if (person.guest === 1 || person.owner_id !== null) return refused("not a person");
      const now = new Date().toISOString();
      // An existing member is never made a partner: they have rooms, and a history in them, that no wall can take back. Invite people as partners.
      if (call.partner && !wall.isPartner(call.userId)) return refused("invite instead");
      if (!call.partner && wall.isPartner(call.userId)) {
        await db.batch([...setting(call.userId, false, now), statement(GRANT_OPEN_ROOMS, call.userId, now)]);
      }
      await wall.load();
      await context.publishPerson(call.userId);
      return { ok: true, partner: wall.isPartner(call.userId), userId: call.userId };
    }
    case "rename-account": {
      if (!administrator) return refused("forbidden");
      const [target] = await db.all<{ id: UserId }>(`SELECT id FROM users WHERE id = ? AND owner_id IS NOT NULL AND status = 0`, call.accountId);
      if (!target) return refused("not found");
      if (call.name !== undefined && (await context.nameRefused(call.name))) return refused("name refused");
      const username = call.username === undefined ? undefined : usernameOf(call.username);
      if (username !== undefined && username !== "" && (!isUsername(username) || (await context.usernameRefused(username, target.id)))) return refused("username refused");
      const now = new Date().toISOString();
      await db.batch([
        ...(call.name === undefined ? [] : [statement(`UPDATE users SET name = ?, updated_at = ? WHERE id = ?`, call.name, now, target.id)]),
        ...(username === undefined ? [] : [statement(`UPDATE users SET username = ?, updated_at = ? WHERE id = ?`, username === "" ? null : username, now, target.id)]),
      ]);
      await context.publishPerson(target.id);
      const owner = (await db.all<{ owner_id: UserId }>(`SELECT owner_id FROM users WHERE id = ?`, target.id))[0]!.owner_id;
      const account = (await ownedAccounts(db, owner)).find((candidate) => candidate.id === target.id)!;
      return { ok: true, account };
    }
    case "create-account": {
      if (!administrator) return refused("forbidden");
      const [owner] = await db.all<{ id: UserId; partner: number; owner_id: UserId | null; role: number; guest: number }>(`SELECT id, partner, owner_id, role, guest FROM users WHERE id = ? AND status = 0`, call.ownerId);
      if (!owner) return refused("not found");
      if (owner.owner_id !== null || owner.role === 2 || owner.guest === 1) return refused("not a person");
      if (await context.nameRefused(call.name)) return refused("name refused");
      const id = sortableId();
      const now = new Date().toISOString();
      const partner = owner.partner === 1;
      await db.batch([
        statement(
          `INSERT INTO users (id, name, email_address, owner_id, partner, rooms_picked, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          call.name,
          addressOf(id),
          owner.id,
          partner ? 1 : 0,
          partner ? 1 : null,
          now,
          now,
        ),
        // An account of an ordinary member is in the open rooms they are, as anyone is; a partner's is in none.
        ...(partner ? [] : [statement(GRANT_OPEN_ROOMS, id, now)]),
      ]);
      await wall.load();
      await context.publishPerson(id);
      const account = (await ownedAccounts(db, owner.id)).find((candidate) => candidate.id === id)!;
      return { ok: true, account };
    }
  }
}

/** The statements that make `userId` and their accounts partners or ordinary people: a partner is a member, kept out of the automatic memberships (`rooms_picked`, as a bot kept to rooms picked is). */
function setting(userId: UserId, partner: boolean, now: string): Statement[] {
  return partner
    ? [statement(`UPDATE users SET partner = 1, rooms_picked = 1, role = 0, updated_at = ?2 WHERE id = ?1 OR owner_id = ?1`, userId, now)]
    : [statement(`UPDATE users SET partner = 0, rooms_picked = CASE WHEN EXISTS (SELECT 1 FROM partner_pair_agents WHERE partner_pair_agents.agent_id = users.id) THEN 1 ELSE NULL END, updated_at = ?2 WHERE id = ?1 OR owner_id = ?1`, userId, now)];
}
