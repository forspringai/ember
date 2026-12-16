# The partner layer

Ember's workspace gives everyone every room open to everyone and the whole people list. This copy adds a
**partner** role for people from outside the workspace's own team, and **accounts that belong to a
person**, which AI apps connect as through Outside AI. It is a layer: its code lives in its own files, and
reaches Ember's through the few small hooks in the table below, so that merging Ember's updates stays
cheap ([upstream sync](forspring-upstream-sync.md)). The names are generic (`partner`, `owner`), so the
layer can be offered upstream as it is.

## What it does

A **partner** is a member who:

- is put in **no room** on their own: not on joining, nor when a room is made, nor when one is opened
  to everyone, nor when a ban is lifted. They are in the rooms an administrator puts them in, and so
  see only those rooms, their search, their files, their past hangs, their unread marks and mentions,
  their pushes, and what Outside AI reads as them;
- is told of only **the people they share a room with**: in the people directory, profiles and avatars,
  mention suggestions, DM candidates, Available Agents (and @ember, which is in none of their rooms),
  the welcome DMs of new members (a partner welcomes no one), and presence;
- hears **live frames** about a person (profile changes, presence) only when they share a room with them,
  sent through the Workspace's targeted `tell` (`tellAllBut`), and nothing is changed for a workspace
  without partners: the broadcast path is the one it always was while no one is a partner;
- can't create rooms, can't use @everyone, can start a DM only with people they share a room with, and
  is never put in a DM with another partner they share no room with, and can't be made an administrator.

An administrator makes someone a partner **when inviting them** (`POST /api/partner/invitations`, the
same as `POST /api/invitations` but whoever joins with the address is a partner), or later
(`PUT /api/partner/people/<id>`, `{ "partner": false }`), which makes a partner an ordinary member again and
puts them in every open room. Making an existing member a partner is refused: only people invited as
partners are partners, since a member has rooms and a history that no wall can take back.
Administrators and ordinary members see what they always did.

An **account that belongs to a person** (`users.owner_id`) is made by an administrator
(`POST /api/partner/accounts`, `{ name, ownerId }`) and is listed to administrators and to its owner
(`GET /api/partner/accounts`). The people directory and a person's page show it with its owner, as
`owner: { id, name }`. It has no password and can't sign in: its owner (or an administrator) connects an AI
app as it, by answering the Outside AI request with `as: <account id>`. It inherits its owner's reach:
the account of a partner is a partner's (and takes the partner's flag with it when that changes), and
sees only the rooms it's put in; the account of an ordinary member is in every open room, as they are.

## How it is stored

Migration `0500_forspring_partner_role.sql` adds `users.partner`, `users.owner_id` and the
`partner_invitations` table. A partner also has `users.rooms_picked = 1`, the flag a chat bot kept to the
open rooms an administrator picked has: every statement that gives people the open rooms already leaves
those out, which is how a partner is kept out of new and opened rooms and of a lifted ban with no edit to
those statements. The partners' ids are also kept in memory by the Workspace (`partner/wall.ts`), read
when it starts.

## The code

| File | What |
|---|---|
| `apps/worker/src/partner/wall.ts` | `Wall`: who is a partner, and who shares a room with whom; the filters and the list of who a frame must not reach |
| `apps/worker/src/partner/layer.ts` | What administrators and owners ask of it: set a partner, invite partners, make accounts that belong to people |
| `apps/worker/src/partner/routes.ts` | The `/api/partner/...` routes |
| `packages/protocol/src/partner.ts` | The layer's request types and their parsing |
| `apps/worker/migrations/0500_forspring_partner_role.sql` | The schema |
| `apps/worker/test/partner-*.test.ts`, `apps/worker/test/forspring-layer.test.ts` | The tests; the last is the tripwire for the hooks below |

## Hook table

Every edit the layer makes to a file of Ember's. Keep each small, and keep this table in step: the
tripwire test (`apps/worker/test/forspring-layer.test.ts`) has one test per row and fails naming the row.

| File | Where | What the hook does |
|---|---|---|
| `apps/worker/src/migrations.ts` | `MIGRATIONS`, and its import | Lists migration 0500 |
| `apps/worker/src/index.ts` | `apiAction`, and its import | Asks `partnerAction` for the `/api/partner/...` routes before Ember's own |
| `apps/worker/src/outside/api.ts` | `answerOf`, `answerOutsideAsk` | Reads `as` from an answer and passes it to `connectOutside` |
| `apps/worker/src/workspace.ts` | constructor, field `wall` | Makes the `Wall`, loads it before anything is answered, gives it to the store and presence |
| | `broadcast` | A frame about one person (`user.updated`, `user.gone`) goes by `tellAllBut` to everyone but the partners who share no room with them |
| | `mayCreateRoomsAs` | A partner may not create rooms |
| | `startDirect` | The people named are narrowed to those a partner may hold a DM with (`Wall.directMembers`) |
| | `directory`, `person` | Entries show the owner of an account that belongs to a person (`withOwners`); `person` hides someone a partner can't see |
| | `avatarOwner`, `isListedTo` | Hide, from a partner, someone they can't see (avatars, reports, blocks) |
| | `changeRole` | A partner can't be made an administrator |
| | `addMember` | Whoever was invited as a partner is joined as one, welcomed by no one, and the Wall reloaded; @ember doesn't welcome them |
| | `connectOutside` | Connects as an account that belongs to the person, when `as` is given and they own it or are an administrator |
| | `changeRoom`, `changeMembers`, `createRoom` | Refuse putting a partner in a room unless an administrator does, two partners who share no room in one room, and opening a room that has a partner in it (`Wall.refusesMembers`, `hasPartnerMember`) |
| | `workspaceSettings` | No join code for a partner |
| | `mentionedPeople`, `mentionedRooms` | Take the room the message is written in, and name no one, and no room, a partner there can't see (`Wall.mentionable`) |
| | `createLinkedMember` caller (`signInElsewhere`) | Reloads the Wall, and sends no welcome DMs for an address invited as a partner |
| | `partnerCall`, `withOwners` | New: the layer's one Workspace call, and the owner decoration |
| `apps/worker/src/workspace-store.ts` | constructor | Takes the `Wall` (optional) |
| | `createMember`, `NewPerson.partner` | A partner joins marked, in no room, instead of in every open room |
| | `welcomers` | A partner welcomes no one |
| | `directory`, `mentionable`, `directPeople` | Filtered to who a partner shares a room with |
| | `availableAgents` | Filtered the same, and no @ember for a partner |
| | `notifyingMentions` | No @everyone for a partner |
| | `roomSettings` | A room's people list filtered by the wall |
| | `pastHuddles` | A past hang's people filtered by the wall |
| | `GRANT_OPEN_ROOMS_TO_USER` | Leaves out anyone with `rooms_picked` set, so restoring a partner or any other grant puts them in no room |
| | `createLinkedMember`, `MENTIONABLE_SHARED_PEOPLE` | Marks an address invited as a partner before any room is given; the partner's @-list chosen by shared rooms before the page is cut, with `%` and `_` as themselves |
| | `GRANT_ROOM_TO_ACTIVE_USERS`, `GRANT_OPEN_ROOMS_TO_UNBANNED` | No edit: they leave out `rooms_picked IS NOT NULL` already, which partners have |
| `apps/worker/src/chat-room.ts` | `readBody` | Passes the room (`ctx.id.name`) to `mentionedPeople` and `mentionedRooms` |
| `apps/worker/src/outside/store.ts` | `CONNECTIONS` | A connection of an owned account is good only while its owner is active |
| `apps/web/src/components/outside-connect-page.tsx` | `OutsideConnectPage` | The "Connect as" picker (`partner/connect-as.tsx`), and `as` sent with the answer |
| `apps/web/src/components/workspace/workspace-settings-page.tsx` | Membership | Mounts `PartnerCard` |
| `apps/web/src/lib/api.ts` | `answerOutsideAsk` | Takes the `as` account |
| `packages/protocol/src/outside.ts` | `OutsideAnswer` | Optional `as` |
| `apps/worker/src/presence.ts` | constructor, `said`, `tellChanges`, `sendPresence` | A partner's tab is told who is active only among the people it shares a room with |
| `apps/worker/test/storage.test.ts` | `MIGRATED_TABLES` | Lists the `partner_invitations` table, which the test checks each kind of object has |
| `packages/protocol/package.json` | `exports` | `@ember/protocol/partner` |
| `packages/protocol/src/index.ts` | `DirectoryUser` | Optional `owner` |

## Running it

On a deployment that uses partners: turn the join link, open sign-up and the email domains off, don't use
SSO or Memberful (a person who signs in elsewhere with an address invited as a partner is made one, but the
fewer ways in the better), and turn "Must be admin to create new rooms" on. Put a partner only in rooms made
fresh for them, never in a room with a history of other people. The Workspace keeps the partners' ids in
memory, so after SQL run outside the Worker (an out-of-band edit of `users.partner` or `owner_id`) restart
it. When the owner of an account is removed, banned, suspended, deleted or deactivated, the account's
apps stop being answered at once (`outside/store.ts` asks the owner's status), and the owner lists and ends
an account's connections at `GET`/`DELETE /api/partner/accounts/<id>/connections[/<connection>]`.

## What the wall doesn't do

- The web app hides nothing of its own for a partner: the Worker refuses each action, and the lists
  come back filtered, so the screens show what the Worker allows.
- Removing an owner leaves their accounts as rows (unusable: their apps are refused); an administrator
  removes them.
