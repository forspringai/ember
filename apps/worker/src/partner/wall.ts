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

  constructor(private readonly db: Db) {}

  /** Reads who the partners are, before the Workspace answers anything. */
  async load(): Promise<void> {
    const rows = await this.db.all<{ id: UserId; partner: number; owner_id: UserId | null }>(`SELECT id, partner, owner_id FROM users WHERE partner = 1 OR owner_id IS NOT NULL`);
    this.partners = new Set(rows.filter(({ partner }) => partner === 1).map(({ id }) => id));
    this.owned = new Set(rows.filter(({ owner_id: ownerId }) => ownerId !== null).map(({ id }) => id));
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
