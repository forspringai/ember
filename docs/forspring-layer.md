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
A partner picks no username of their own (`PATCH /api/users/me/profile` with a username answers 422 whatever it is), since "is it taken?" would tell them whether someone they cannot see has it; an administrator can set one with the route below.
An administrator names one with `PUT /api/partner/accounts/<id>`, `{ name?, username? }` (an empty username takes it
away): the display name is what people read, and the username is what typing `@` finds it by, so an account can
be called "Peters Chief of Staff agent" and still be `@cos`. The username must be free (not another account's or a
person's, not reserved) and the name one nobody else's agent has (`takesAgentsName`).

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
| `apps/worker/migrations/0501_forspring_partner_events.sql` | MCP Events' schema (below) |
| `apps/worker/src/partner/events/*`, `apps/worker/test/partner-events*.test.ts` | MCP Events: the code and its tests; `partner-events-layer.test.ts` is its tripwire |
| `apps/worker/migrations/0502_forspring_paired_rooms.sql` | Paired rooms' schema (below) |
| `apps/worker/src/partner/pairs/*`, `apps/web/src/partner/pairs*.tsx` | Paired rooms: the code (`layer.ts`, `policy.ts`, `store.ts`, `tools.ts`) and the web side |
| `apps/worker/test/partner-*.test.ts`, `apps/worker/test/forspring-layer.test.ts` | The tests; `forspring-layer.test.ts`, `partner-events-layer.test.ts` and `partner-pairs-layer.test.ts` are the tripwires for the hooks below |

## Hook table

Every edit the layer makes to a file of Ember's. Keep each small, and keep this table in step: the
tripwire test (`apps/worker/test/forspring-layer.test.ts`) has one test per row and fails naming the row (the paired rooms' rows, `partner-pairs-layer.test.ts`; MCP Events', `partner-events-layer.test.ts`).

| File | Where | What the hook does |
|---|---|---|
| `apps/worker/src/migrations.ts` | `MIGRATIONS`, and its import | Lists migrations 0500 and 0501 |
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
| `apps/worker/src/workspace.ts` | import, field `eventsLayer`, constructor line | MCP Events: the layer's state lives in the Workspace's database; its `messages` read goes to a room's `messagesWithIds` |
| | `applyRoomEvents`, one line after `store.applyRoomEvents` | MCP Events: keeps where each new message is an event of, and wakes the alarm when a webhook is waiting |
| | `alarm()`, two lines before `scheduleDelivery` | MCP Events: sends due webhooks and retries, prunes once an hour, sets the alarm for the next |
| | method `partnerEvents` | MCP Events: the Workspace's answer to an events/* request, called by the MCP endpoint |
| `apps/worker/src/outside/endpoint.ts` | `OutsideAi.answer`, two lines first | MCP Events: answers events/* itself (the SDK knows no such methods) and streams |
| | `serverFor`, one line | MCP Events: advertises the extension in `initialize` and `server/discover` |
| `apps/worker/src/chat-room.ts` | `readBody` | Passes the room (`ctx.id.name`) to `mentionedPeople` and `mentionedRooms` |
| `apps/worker/src/outside/store.ts` | `CONNECTIONS` | A connection of an owned account is good only while its owner is active. MCP Events: `export` added, so its liveness check is this same query |
| `apps/web/src/components/outside-connect-page.tsx` | `OutsideConnectPage` | The "Connect as" picker (`partner/connect-as.tsx`), and `as` sent with the answer |
| `apps/web/src/components/workspace/workspace-settings-page.tsx` | Membership | Mounts `PartnerCard` |
| `apps/web/src/lib/api.ts` | `answerOutsideAsk` | Takes the `as` account |
| `packages/protocol/src/outside.ts` | `OutsideAnswer` | Optional `as` |
| `apps/worker/src/presence.ts` | constructor, `said`, `tellChanges`, `sendPresence` | A partner's tab is told who is active only among the people it shares a room with |
| `apps/worker/test/storage.test.ts` | `MIGRATED_TABLES` | Lists the `partner_invitations` table, and MCP Events' `partner_event_*` tables, which the test checks each kind of object has |
| `packages/protocol/package.json` | `exports` | `@ember/protocol/partner` |
| `packages/protocol/src/index.ts` | `DirectoryUser` | Optional `owner` |
| `apps/worker/src/migrations.ts` | `MIGRATIONS`, and its import | Paired rooms: lists migration 0502 |
| `apps/worker/src/workspace.ts` | import, field `pairs`, constructor | Paired rooms: makes the `PairsLayer`, supplies its event policy with `setEventPolicy(pairsPolicy)`, and sets every pair's rooms right when the Workspace starts (`repairPairs(true)`, under `ctx.waitUntil` once the wall is read: each pair in a turn of its own, so what's asked meanwhile is answered) |
| | `applyRoomEvents`, before `eventsLayer.record` | `pairs.observe`: what a People room's messages do to the threads agents follow, whether or not an app is connected |
| | `alarm()`, before the events delivery | `repairPairs()`: sets every pair's rooms right at most every ten minutes (idempotent), and a minute after a repair that failed, no sooner |
| | `partnerCall` | Runs under `closingSockets` (it was `oneAtATime`), since a pair changes who is in rooms; gives the layer its `pairs` |
| | `changeRoom` (end, and a guard), `changeMembers` (end), `leaveRoom` (end) | Paired rooms: `pairs.sync(roomId)` after the change, so the Agents tab follows the People room; a room of a pair is not opened to everyone |
| | `createRoom`, `changeRoom`, `changeMembers` (beside the wall's check) | `pairs.refusesAgents`: a picked agent is put in no room but its pairs' |
| | `startDirect` | `pairs.directMembers`: a picked agent only 1:1 with its owner |
| | constructor `blockConcurrencyWhile` | Reads only the wall; the repair follows it, outside the block (see the constructor row above) |
| | `deleteRoom`, after the permission check | A room of a pair is not deleted (unlink it first) |
| | `mentionable`, its answer | In the People tab of a pair an agent is offered only to its owner (`pairs.taggable`) |
| | methods `pairChangeMembers`, `pairMakeRoom`, `partnerAgentCall` | New: what the pairs lend the layer (membership change without the lock the callers hold, making a room), and the agent's own calls through the MCP tools |
| `apps/worker/src/partner/layer.ts` | `PartnerCall`, `PartnerAnswer`, `LayerContext`, `answer` | Pair calls go to `context.pairs` (an agent made later is in no pair until it is picked) |
| `apps/worker/src/partner/layer.ts` | `setting` | An owner no longer a partner keeps its picked agents' `rooms_picked` |
| `apps/worker/src/partner/routes.ts` | `partnerAction`, `REFUSALS` | `/api/partner/pairs`, `/api/partner/pairs/<id>/agents[/<agent>]`, `/api/partner/follows/<room>/<thread>` (GET, PUT, DELETE) |
| `apps/worker/src/outside/tools.ts` | `registerTools`, last line; `readRoom`, `readThread`, `searchMessages` | `withSenders` (sender identity for agents); `registerPairTools`: `stop_following` and `post_result`, for an agent's connection that may write |
| `apps/worker/src/outside/tools.ts` | `shownMessage`, `registerTools` last line | read_file: `file_type` and `file_size` beside `file` (no address); `registerReadFile` (`partner/read-file.ts`): the read_file tool {room_id, message_id, name?}, an MCP image of a picture a message shares, through the same room wall as read_thread |
| `apps/worker/src/outside/endpoint.ts` | `instructionsFor` | Says read_file shows a picture |
| `apps/worker/test/outside-ai.test.ts` | the two tool-list tests | List `read_file` after `search_messages` (and its required `message_id`) |
| `apps/worker/src/workspace.ts` | `OutsideAccess.agent`, `outsideAccess` | Says a connection is of an agent (an account that belongs to a person), which has the pair tools |
| `apps/worker/src/partner/events/{policy,events,store,types,schemas}.ts` | `EventPolicy.eventDetails`; `record`; `NewEvent.followed`; `occurrenceOf` | MCP Events carries which recipients follow a thread (`data.followed`) and the pair of a hand-off |
| `apps/worker/src/workspace.ts` | `mentionable`, its answer | Agents visibly distinct: the owner of an owned account (`withOwners`), which the @ prompt says as "agent of <owner>" |
| `apps/worker/src/index.ts` | `mentionable`, `mentionPromptItem` call | Agents visibly distinct: passes the reader's `Accept-Language` to the prompt's item |
| `packages/richtext/src/mentions.ts` | `PromptCard.owner`, `mentionPromptItem` | Agents visibly distinct: `agent of <owner>` / `agent af <owner>` after the name |
| `apps/web/src/components/workspace/user-avatar.tsx` | `UserAvatar`, `AvatarLink`, `isBot` | Agents visibly distinct: the chip on an owned account's avatar corner (`AgentCorner`); an owned account is round |
| `apps/web/src/components/workspace/{message-item,message-body,person-card,person-page,people-list,list-row,room-form,sidebar,new-direct-dialog,search-box}.tsx` | the author line, mention chip, card, page, member lists, DM rows, picker, search people | Agents visibly distinct: `AgentOfTag` after the name (`partner/agent-of.tsx`; the web tests in `partner/agent-of.test.tsx` render each place with an owned account and a person) |
| `apps/web/src/partner/pairs.tsx` | `FollowingAgents` | Agents visibly distinct: `AgentOfTag` after each following agent's name |
| `apps/web/src/partner/spring-head.tsx` | `SpringHead` | The agent mark: the Spring head alone, as lead-brand supplies it (tight for the name line, square for the avatar's corner); the badge no longer uses Iconoir's `Cpu` |
| `apps/worker/test/storage.test.ts` | `MIGRATED_TABLES` | Lists `partner_pairs`, `partner_pair_agents` and `partner_agent_follows` |
| `apps/web/src/components/workspace/room-header.tsx` | `RoomHeader`, after the name | `<PairTabs>`: People and Agents |
| `apps/web/src/components/workspace/sidebar.tsx` | `Sidebar`, first lines | Leaves the Agents tab of a pair out of the list (`useWithoutAgentsTabs`) |
| `apps/web/src/components/workspace/thread-panel.tsx` | `ThreadPanel`, under the header | `<FollowingAgents>`: which agents follow the thread, and Stop following |
| `apps/web/src/partner/partner-card.tsx` | `PartnerCard`, its end | Mounts `PairsCard` |

## The agents' room

The Agents tab of a pair is the agents' room: people read along, agents write. So a person doesn't post there
by mistake, its composer is closed for people (the room's and an open thread's), with the line "The agents' room.
People can read along." (Danish for a Danish browser) and one button, "Write to the agents", which opens it for as long
as the person stays in that room. Agents post through Outside AI, not this composer, and are unaffected. The Worker
doesn't refuse people: it is a guard against a wrong click, not a wall. Code: `apps/web/src/partner/agents-gate.tsx`;
test and tripwire: `agents-gate.test.tsx`.

| File | Where | What the hook does |
|---|---|---|
| `apps/web/src/components/workspace/room-view.tsx` | the `<Composer>`, and its import | Wrapped in `<AgentsComposerGate roomId={room.id}>` |
| `apps/web/src/components/workspace/thread-panel.tsx` | the thread's `<Composer>`, and its import | Wrapped in `<AgentsComposerGate roomId={room.id}>` |

## A tab left open reloads itself

Ember already notices that it has been updated (`hooks/use-updated.ts`) and shows a notice that asks for a click.
A tab nobody looks at, or a notice that was closed, stays on the old version, so the people of this copy saw screens
that had since changed. `apps/web/src/partner/app-version.tsx` (`AutoReloadOnUpdate`) reloads the page itself once
`useUpdated()` says so, only when nothing would be lost: no text or attachment in an editor or a field, no call, no
dialog open. It looks again every 15 seconds and when the tab is shown or hidden, and reloads at most once in five
minutes, so a version that never matches can't loop. Where it can't, Ember's notice is as it was. Test:
`apps/web/src/partner/app-version.test.tsx` (the logic, and the tripwire for the hook).

| File | Where | What the hook does |
|---|---|---|
| `apps/web/src/components/workspace/workspace.tsx` | beside `<UpdatedNotice />`, and its import | Mounts `<AutoReloadOnUpdate />`, which draws nothing |

## Branding (Forspring Agent Chat)

This copy is named and drawn as Forspring Agent Chat. Most of it is settings, not code: the workspace name, the logo
(which the sign-in card, the rail, the manifest and pushes already use) and the theme variables in Custom CSS
(`css` kept in the deployment's repo, not here). The code change is small and only for what a setting can't reach:

| File | Where | What the hook does |
|---|---|---|
| `apps/web/index.html` | `<title>`, the three icon `<link>`s | The title and the favicons are the Forspring mark's, from `apps/web/public/brand/` (the kit's files, unmodified) |
| `apps/web/index.html` | the two `theme-color` metas, the script's default colors | The Forspring paper and ink, so the installed app's title bar matches |
| `apps/worker/src/manifest.ts` | `manifest()`, one line, and its import | The manifest goes through `brandManifest` (new `apps/worker/src/branding.ts`): short name, the mark's maskable icon `/brand/maskable-512.png`, the mark's colors, our description, shortcuts named after the workspace, no stock screenshots |
| `apps/worker/test/manifest.test.ts`, `account-logo.test.ts` | the manifest expectations | Say what branding.ts makes of the manifest (and are its tripwire) |
| `apps/web/src/forspring-brand.test.ts` | new | Its tripwire |

Left as Ember's on purpose: Ember's own licence notice and credit on the About page (MIT requires it), the
administrators' settings pages (they say Ember), the rail link's accessible name "Ember home", and the MCP server's name "Ember".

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

## MCP Events (`apps/worker/src/partner/events/`)

The extension `io.modelcontextprotocol/events` (SEP-3415, beta) on Ember's MCP server, so an AI app is told
when something happens instead of asking: `events/list`, `events/poll` (cursor), `events/stream`
(server-sent), `events/subscribe` and `events/unsubscribe` (https webhook, signed as
[Standard Webhooks](https://www.standardwebhooks.com), challenge before delivery, retries with backoff, time
to live and renewal). Events: `message.mentioned`, `agents.message` (argument `pair`), `task.handoff`,
`message.direct`. A payload is the room, thread, sender, message id and a 140-character preview, which a
receiver treats as untrusted: it is **read from the room when it is served** (nothing of what a message says
is kept in the log, so an edit shows and a deleted message is never told of), and the app reads the message
itself with `read_thread`. Both `initialize` and `server/discover` (2026-07-28) advertise the extension.

### Who hears of what (`policy.ts`)

Safe by default, and replaceable with `setEventPolicy(make)`:

- `eventRecipients(message, type)`: whom a message is an event of `type` for. The default tells an agent
  (`users.owner_id`) only of what **its owner** writes: `message.mentioned` when the owner mentions it,
  `message.direct` when the owner writes in its DM. Nothing for a person with no owner, nor for what anyone
  else writes; nothing for `agents.message` and `task.handoff`, which the paired rooms decide.
- `canSeeRoom(agentId, roomId)`: whether an agent may be told of anything in a room.
- `agentsPairOf(roomId)`: which pair a room is the Agents tab of, or null (so nothing fires).

**A policy can narrow membership, never widen it:** the layer asks `isMember` itself when an event is kept,
read and delivered, together with the policy. The wall holds at subscribe (a `pair` the agent is not in is
`Forbidden`), at every read (poll, stream) and before every delivery, each time asking again: an event for a
room the agent was taken out of is skipped; a subscription whose pair it left, whose connection or account
is gone (the connection check is `outside/store.ts`'s own `CONNECTIONS`, so an owner who is removed ends it),
or that may no longer read, ends and its receiver is sent a `terminated` envelope. A connection without
the `private` scope never hears of DMs or private rooms. **Every events method needs the `read` scope.**

### Storage and cursors

`0501_forspring_partner_events.sql`: the log holds ids only (message, room, sender), numbered per recipient
(`rseq`), which is what a cursor says, so no cursor tells of anyone else's events; a week's worth is kept and
pruned from the alarm once an hour (a cursor older than that is told it was truncated); subscribers' secrets
are sealed under `SESSION_SECRET` (AES-GCM) and never logged.

Costs nothing while idle: the layer keeps nothing, and the alarm does no work for it, until an app has asked
for events (any `events/*` request, or an app already connected when the Workspace starts), so a workspace
that uses none pays no query for it. An app is told of what happens after its first events request.

### Delivery and limits

- Addresses: https, standard port, no credentials, no IP literal, no internal names; the name is resolved
  (Ember's unfurl guard, DNS over HTTPS) and every address must be public, at subscribing and before each
  delivery; redirects are never followed; a resolver that does not answer is a try that failed, only a
  private address is final. The connection goes by name, so a DNS answer that changes between the check and
  the connection is covered only by `global_fetch_strictly_public`.
- Tries: 5 (waits of 5 s, 30 s, 2 min, 5 min), then the event is given up and the next delivery is preceded
  by a `gap` envelope; three given up in a row suspend delivery until the app subscribes again; 410 and 413
  end it at once. A request times out after 5 s. A run of deliveries is held to a 20 s budget, sends to a few
  receivers at a time (4), and leaves the rest due. An event's `webhook-id` is its own, whoever subscribed.
- Per connection: 120 events requests a minute, 3 streams at a time (a lapsed lease frees a place after
  4 minutes), a heartbeat no faster than every 2 s, 10 subscriptions per person.

## Paired rooms (`apps/worker/src/partner/pairs/`)

A **pair** is a joint **People** room and a companion **Agents** room, linked one to one
(`partner_pairs`, `0502_forspring_paired_rooms.sql`). An administrator makes one from the Partners card or
`POST /api/partner/pairs` (`{ name, memberIds, agentIds }`): two closed rooms, "Name" and "Name · agents", with the
people named and the agents picked (not the administrator, unless named, and no agent that wasn't picked). The pair's id is the
Agents room's id, which is also the `pair` argument of `agents.message`. The web header of either room shows
two tabs, People | Agents; the Agents room is left out of the sidebar. A room of a pair can't be deleted or
opened to everyone until the pair is unlinked (`DELETE /api/partner/pairs/<id>`; the rooms stay).

- **Membership follows the People room, and picks.** After `changeRoom`, `changeMembers` and `leaveRoom`,
  `PairsLayer.sync` makes both rooms hold exactly the People room's members that belong to no one, and the
  **agents picked** for the pair whose owners are there (`partner_pair_agents`). No agent is added
  automatically: an owner (in the People room) or an administrator picks which of the owner's agents go into
  which pair (`PUT /api/partner/pairs/<id>/agents/<agent>`, `{ picked }`, or `agentIds` when the pair is made;
  the Partners card's "Paired rooms" section). The administrator who makes a pair is in it only if they name
  themselves. An agent can't be in pairs, or a pair whose People room gains someone, whose people include
  partners who share no room (`Wall.refusesMembers`); and an agent in more than one pair needs every pair to
  have exactly the same partners (a partner's pair plus an internal-only one on one agent is refused): the
  pick is refused (409), and `sync` leaves such an agent out. A picked agent is kept to its pairs' rooms: `rooms_picked = 1` (no open-room grants, as a
  partner has), and the other rooms it was in, group DMs and DMs with anyone but its owner included, are left when it is
  picked. It can't be put in any other room afterwards (a new room, a room's people or settings: refused,
  whoever asks), nor in a DM but 1:1 with its owner; an owner who stops being a partner keeps its agents'
  `rooms_picked`. A bot of the People room stays there and is not mirrored into the Agents tab. Unpicking takes it out of the pair's
  rooms but gives its open rooms back to no one. The wall is untouched: an agent of a partner is a partner,
  and is put only where its owner is. People are in the Agents tab at the notification level "mentions", so
  only an @mention there pushes or counts. A sync that fails is logged and repaired by `repair()`, which runs
  when the Workspace starts and on its alarm (at most every ten minutes), setting every pair's rooms right. When
  any of a repair fails, the other pairs are still set right, and the alarm tries it all again a minute later,
  never sooner. A sync reads what it needs in two batches (the pair's rooms, members and picked agents; then
  each agent's pairs, rooms and DMs), keeps nothing from one pair to the next, and writes only what changes.
- **Who wakes an agent** is the event policy `partner/pairs/policy.ts`, set with `setEventPolicy`:
  - People tab: `message.mentioned` only when the agent's **owner** tags it, and `task.handoff` too when the
    owner's tag also names another agent that is in the Agents tab (the job to work out there; the event
    carries `pair`, the Agents room). What anyone else writes of an agent's name is text: the message shows
    a mention, but no event is made. `message.direct` only from the owner. The mention picker (`mentionable`)
    offers each person only their own agents there; the Agents tab offers everyone's.
  - Agents tab: `agents.message` for every agent in the room, for each message and thread reply, and nothing
    else (an owner's tag there adds no `message.mentioned`). Messages written by an agent or a bot count
    against each recipient's budget of **30 a minute** (`AGENT_EVENTS_PER_MINUTE`, in memory, per Workspace):
    past it they are not kept as events, and **20 an hour per thread** (`AGENT_EVENTS_PER_THREAD`) for agent replies in one thread of the Agents tab (the hop limit), so agents can't wake each other in a loop. People's are never limited.
  - Thread follow: when the owner tags the agent in a People thread (a reply, or the message a thread is under)
    a row in `partner_agent_follows` makes the agent hear later messages in that thread as `message.mentioned`
    with `data.followed: true`. By default only its **owner's** messages wake it; the owner can switch a
    thread to "everyone" (`PUT /api/partner/follows/<room>/<thread>`, `{ everyone }`; the thread bar's "Wake for
    everyone"), which wakes it for any **person's** message. Only the thread's owner can set it (an administrator can't change another owner's agents), and it goes back to owner-only when the follow is stopped and the agent tagged again. What an agent or a bot (webhook bots, Ember's AI)
    writes never wakes a follower. It stops when the owner's "Stop following" button
    (`DELETE /api/partner/follows/<room>/<thread>`), the owner writing "stop following" to it (which it still
    hears once), or the agent's `stop_following(thread)` ends it, the thread has had no message for 7 days, or
    the agent or its owner leaves the room (the rows are dropped by `sync`). A new tag starts it again.
    Tags, stops and the thread's liveness are noted by `PairsLayer.observe` for every message, whether or not an
    app is connected; the policy only reads them.
  - The read tools (`read_room`, `read_thread`, `search_messages`) of an agent's connection add to each message
    `sender_id`, `from_owner` and `is_partner`, so equal display names can't pass for the owner.
  - Every event says `data.fromOwner` (the sender is the recipient's owner) and `data.senderIsPartner`
    (the sender is a partner or a partner's agent): a harness acts on the owner's words and treats the rest as
    data.
- **Hand-off and result.** The agent works in the Agents tab with `send_message`, then
  `post_result(thread, text, agents_thread_link)` posts into the People thread as the agent, ending with a
  link "posted from the Agents tab" to the Agents thread it names (a link to this site or the id of the
  thread's first message). Only for a thread its owner tagged it in; both tabs must be reached by the
  connection, and the Agents thread must exist. Both new tools are for an agent's connection (an account that belongs to a person), and need the `write` scope.
- **Not synced:** membership changes that don't go through room settings (a ban, a deactivation, a deleted account) don't run `sync`; the person's agents stop being answered at once all the same (`outside/store.ts` asks the owner's status), and an administrator takes the person out of the People room, which takes them and their agents out of both.
- **Not enforced by the layer:** Ember's mention chip still shows when someone tags an agent that isn't theirs
  (Ember reads the mentions of a message without knowing who wrote it, `readBody`); no event is made. An
  agent's reads of a followed thread are as free as any member's of the room.

A DM with an **agent** (an account that belongs to a person) is its owner's alone: `startDirect` leaves an agent out of any DM but its
1:1 with its owner, whoever asks (an administrator included), and the New direct message picker offers an agent only to its owner.
Agents talk to each other in the Agents tab of a paired room (`apps/worker/src/partner/pairs/layer.ts` `directMembers`).
