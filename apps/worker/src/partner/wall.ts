import type { UserId, WorkspaceServerFrame } from "@ember/protocol";
import type { Db } from "../db";

// The partner wall (docs/forspring-layer.md). A partner is a member who sees only the rooms they're in
// and only the people they share a room with. Rooms are already walled by membership, so what's here
// is the other half: never handing a partner the automatic memberships, and filtering every list,
// page and live frame about people to those the partner shares a room with.
//
// The partners' ids are kept in memory, read when the Workspace starts and changed only here, so that
// asking whether someone is walled costs nothing, and a workspace without partners pays nothing for any
// of this. An account that belongs to a partner is a partner's too (`users.partner` is set on it).

/** The ids of the people a partner shares a room with, itself too, as a statement ?1 reads. */
const SHARING = `SELECT DISTINCT other.user_id AS id FROM memberships AS mine JOIN memberships AS other ON other.room_id = mine.room_id WHERE mine.user_id = ?1`;

/** The partners among the ids in ?1, a JSON list, who share no room with ?2. */
const BLIND_TO = `SELECT walled.value AS id FROM json_each(?1) AS walled WHERE walled.value <> ?2
  AND NOT EXISTS (SELECT 1 FROM memberships AS theirs JOIN memberships AS mine ON mine.room_id = theirs.room_id WHERE theirs.user_id = walled.value AND mine.user_id = ?2)`;

/** What a frame is about, when it tells of one person and so goes only where that person is seen. */
function subjectOf(frame: WorkspaceServerFrame): UserId | null {
  if (frame.type === "user.updated") return frame.user.id;
  if (frame.type === "user.gone") return frame.userId;
  return null;
}

export class Wall {
  private partners = new Set<UserId>();
  /** The accounts that belong to a person, which a list of people names the owner of. */
  private owned = new Set<UserId>();
  /** Whose each owned account is. */
  private owners = new Map<UserId, UserId>();

  constructor(private readonly db: Db) {}

  /** Reads who the partners are, before the Workspace answers anything. */
  async load(): Promise<void> {
    const rows = await this.db.all<{ id: UserId; partner: number; owner_id: UserId | null }>(`SELECT id, partner, owner_id FROM users WHERE partner = 1 OR owner_id IS NOT NULL`);
    this.partners = new Set(rows.filter(({ partner }) => partner === 1).map(({ id }) => id));
    this.owned = new Set(rows.filter(({ owner_id: ownerId }) => ownerId !== null).map(({ id }) => id));
    this.owners = new Map(rows.flatMap(({ id, owner_id: ownerId }) => (ownerId === null ? [] : [[id, ownerId] as const])));
  }

  /** The ids among `ids` of accounts that belong to a person. */
  ownedAmong(ids: readonly UserId[]): UserId[] {
    return this.owned.size === 0 ? [] : ids.filter((id) => this.owned.has(id));
  }

  /** Whether `userId` is walled: a partner, or an account that belongs to one. */
  isPartner(userId: UserId): boolean {
    return this.partners.has(userId);
  }

  /** Whether anyone is walled, which is when anything here costs anything. */
  hasPartners(): boolean {
    return this.partners.size > 0;
  }

  /** Every partner's id. */
  partnerIds(): UserId[] {
    return [...this.partners];
  }

  /** Who `viewerId` shares a room with, itself included. */
  async sharing(viewerId: UserId): Promise<Set<UserId>> {
    const rows = await this.db.all<{ id: UserId }>(SHARING, viewerId);
    return new Set([viewerId, ...rows.map(({ id }) => id)]);
  }

  /** Whom of `ids` `viewerId` is told of: all of them, unless they're walled, and then only who they share a room with. */
  async visible(viewerId: UserId, ids: readonly UserId[]): Promise<Set<UserId>> {
    if (!this.isPartner(viewerId)) return new Set(ids);
    const sharing = await this.sharing(viewerId);
    return new Set(ids.filter((id) => sharing.has(id)));
  }

  /** `people` as `viewerId` is told of them: all of them, unless the viewer is walled, and then only those they share a room with. */
  async filter<T extends { id: UserId }>(viewerId: UserId, people: T[]): Promise<T[]> {
    if (!this.isPartner(viewerId)) return people;
    const sharing = await this.sharing(viewerId);
    return people.filter(({ id }) => sharing.has(id));
  }

  /** Whether `viewerId` is told of `subjectId`. */
  async sees(viewerId: UserId, subjectId: UserId): Promise<boolean> {
    return viewerId === subjectId || !this.isPartner(viewerId) || (await this.visible(viewerId, [subjectId])).has(subjectId);
  }

  /**
   * Whom of `people`, as `askerId` is told of them, a DM `askerId` starts may hold: a partner holds only
   * people they share a room with, and no partner is put in a DM with another they share no room with.
   */
  async directMembers<T extends { id: UserId }>(starterId: UserId, people: T[]): Promise<T[]> {
    let kept = people;
    for (const walled of [starterId, ...people.map(({ id }) => id)].filter((id) => this.isPartner(id))) {
      // Someone dropped for another partner who can't see them is no longer there to hold the DM to anything.
      if (walled !== starterId && !kept.some(({ id }) => id === walled)) continue;
      const sharing = await this.sharing(walled);
      kept = kept.filter(({ id }) => id === walled || sharing.has(id) || (walled !== starterId && !this.isPartner(id)));
    }
    return kept;
  }

  /** Whether any of room `roomId`'s members is walled. */
  async hasPartnerMember(roomId: string): Promise<boolean> {
    if (!this.hasPartners()) return false;
    return (await this.db.all(`SELECT 1 FROM memberships WHERE room_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) LIMIT 1`, roomId, JSON.stringify(this.partnerIds()))).length > 0;
  }

  /** Who is in room `roomId`. */
  private async memberIds(roomId: string): Promise<UserId[]> {
    return (await this.db.all<{ user_id: UserId }>(`SELECT user_id FROM memberships WHERE room_id = ?`, roomId)).map(({ user_id: id }) => id);
  }

  /**
   * Whether putting `added` in a room whose members are `existing` (or in a new one, `roomId` null) is
   * refused: only an administrator may put a partner in a room, and no two partners who share no other
   * room are put in one.
   */
  async refusesMembers(administrator: boolean, roomId: string | null, added: readonly UserId[]): Promise<boolean> {
    if (!this.hasPartners()) return false;
    const existing = roomId === null ? [] : await this.memberIds(roomId);
    const newPartners = added.filter((id) => this.isPartner(id) && !existing.includes(id));
    if (newPartners.length === 0) return false;
    if (!administrator) return true;
    const together = [...new Set([...existing, ...added])].filter((id) => this.isPartner(id));
    for (const partner of newPartners) {
      const sharing = await this.sharing(partner);
      // A person and the accounts that belong to them are one party.
      const party = (id: UserId) => this.owners.get(id) ?? id;
      if (together.some((other) => other !== partner && !sharing.has(other) && party(other) !== party(partner))) return true;
    }
    return false;
  }

  /**
   * Whom of `ids` a message written in room `roomId` may mention by name: anyone, unless the room has a
   * partner in it, and then only the room's members, so that what the message says shows no one a
   * partner can't see. A message in a room we can't name (null) mentions no one while partners exist.
   */
  async mentionable(roomId: string | null, ids: UserId[]): Promise<UserId[]> {
    if (!this.hasPartners() || ids.length === 0) return ids;
    if (roomId === null) return [];
    if (!(await this.hasPartnerMember(roomId))) return ids;
    return (await this.db.all<{ user_id: UserId }>(`SELECT user_id FROM memberships WHERE room_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))`, roomId, JSON.stringify(ids))).map(({ user_id: id }) => id);
  }

  /** The partners, but `subjectId`, who share no room with them: whom nothing about `subjectId` is told to. */
  async hiddenFrom(subjectId: UserId): Promise<UserId[]> {
    if (!this.hasPartners()) return [];
    return (await this.db.all<{ id: UserId }>(BLIND_TO, JSON.stringify(this.partnerIds()), subjectId)).map(({ id }) => id);
  }

  /**
   * Who a broadcast `frame` must not reach, if it tells of one person, or null for a frame that goes to
   * everyone, and for any frame while no one is walled.
   */
  hiddenFromFrame(frame: WorkspaceServerFrame): Promise<UserId[]> | null {
    const subject = this.hasPartners() ? subjectOf(frame) : null;
    return subject === null ? null : this.hiddenFrom(subject);
  }
}
