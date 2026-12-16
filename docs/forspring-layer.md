# Forspring layer

What our copy of Ember adds to upstream, kept to new modules so an upstream bump merges cheaply. Each
place an upstream file calls into the layer is listed here, with why; `docs/forspring-upstream-sync.md`
says how to merge upstream, and the layer's tests fail with the hook's name when a bump moves one.

## MCP Events (`apps/worker/src/partner/events/`)

The extension `io.modelcontextprotocol/events` (SEP-3415, beta) on Ember's MCP server, so an AI app is
told when something happens instead of asking: `events/list`, `events/poll` (cursor), `events/stream`
(server-sent), `events/subscribe` and `events/unsubscribe` (https webhook, signed as
[Standard Webhooks](https://www.standardwebhooks.com), challenge before delivery, retries with backoff,
time to live and renewal). Events: `message.mentioned`, `agents.message` (argument `pair`),
`task.handoff`, `message.direct`. A payload is the room, thread, sender, message id and a 140-character
preview, which a receiver treats as untrusted. The app reads the message itself with `read_thread`.

New files: `apps/worker/migrations/0101_partner_events.sql` (the log, subscriptions and verified
addresses; a later layer migration takes the next number), `src/partner/events/*`, and the tests
`test/partner-events*.test.ts`.

### The two decisions the rest of the product makes (`policy.ts`)

`setEventPolicy(make)` replaces the default, which goes by room membership alone:

- `eventRecipients(message, type)`: whom a message is an event of `type` for. The partner role and the
  paired rooms decide who is tagged (only the owner), which room is an Agents tab, and what hands a job
  over; the default knows mentions and DMs.
- `canSeeRoom(agentId, roomId)`: whether an agent may be told of anything in a room. The wall.
- `agentsPairOf(roomId)`: which pair a room is the Agents tab of, or null.

The wall holds at subscribe (a `pair` the agent is not in is `Forbidden`), at every read of the log
(poll, stream) and before every webhook delivery, each time asking the policy and the connection's
scopes again: an event for a room the agent was taken out of is skipped, a subscription whose pair it
left, or whose connection or account is gone, ends and its receiver is sent a `terminated` envelope.
A connection without the `private` scope never hears of DMs or private rooms.

### Hook table

| File | Where | Why |
|---|---|---|
| `apps/worker/src/workspace.ts` | import, `eventsLayer` field, constructor line | the layer's state (log, subscriptions) lives in the Workspace's database |
| `apps/worker/src/workspace.ts` | `applyRoomEvents`, one line after `store.applyRoomEvents` | records what each new message is an event of, and wakes the alarm when a webhook is waiting |
| `apps/worker/src/workspace.ts` | `alarm()`, two lines before `scheduleDelivery` | sends due webhooks and retries, and sets the alarm for the next |
| `apps/worker/src/workspace.ts` | method `partnerEvents` | the Workspace's answer to an events/* request, called by the MCP endpoint |
| `apps/worker/src/outside/endpoint.ts` | `OutsideAi.answer`, two lines first | answers events/* itself (the SDK knows no such methods) and streams |
| `apps/worker/src/outside/endpoint.ts` | `serverFor`, one line | advertises the extension in `initialize`/`server/discover` |
| `apps/worker/src/migrations.ts` | import and `MIGRATIONS` entry | the migration above |
| `apps/worker/test/storage.test.ts` | the workspace tables list | names the four `partner_event*` tables |
| `apps/worker/test/storage.test.ts` | the workspace tables list | names the four `partner_event*` tables |

`apps/worker/test/partner-events-layer.test.ts` names a hook in its failure when one is gone.

### Notes

- Subscribers' secrets are kept sealed under `SESSION_SECRET` (AES-GCM, as `sealed.ts` does) and never
  logged; the log keeps events for a week, and a cursor older than that is told it was truncated.
- Addresses: https, the standard port, no credentials, no IP literal, no internal names; the name is resolved
  (Ember's unfurl guard, DNS over HTTPS) and every address must be public, at subscribing and before each
  delivery; redirects are never followed; `global_fetch_strictly_public` backs this in the runtime.
  The connection itself goes by name, so a DNS answer that changes between the check and the connection is
  covered only by that flag.
- Delivery: 5 tries (waits of 5 s, 30 s, 2 min, 5 min), then the event is given up and the next delivery is
  preceded by a `gap` envelope; three given up in a row suspend delivery until the app subscribes again
  (`deliveryStatus.active` is false); 410 and 413 end it at once.
- Stream: lives four minutes, sends a heartbeat when quiet, and ends with a `terminated` notification when
  access ends; the app reconnects with its last cursor.
