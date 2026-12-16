import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { setEventPolicy } from "../src/partner/events/policy";
import { pairsPolicy } from "../src/partner/pairs/policy";
import { connectApp, ownedAccount, setUpAda, standInForTheInternet } from "./partner-events-support";
import { asked, eventsAfter, makePair, mention, startAt, write } from "./partner-pairs-support";
import { joinPartner } from "./partner-support";
import { freshDeploy, workspaceSql } from "./support";

// The layer when no AI app is connected yet (docs/forspring-layer.md): a tag and a stop are remembered
// all the same, since what an agent follows is not an event, and are acted on once an app connects.

beforeEach(freshDeploy);
afterEach(() => {
  setEventPolicy();
  vi.restoreAllMocks();
});

describe("the layer works with no app connected", () => {
  it("records a follow and a stop while no app is connected, and acts on them once one is", async () => {
    standInForTheInternet();
    setEventPolicy(pairsPolicy);
    const ada = await setUpAda();
    const pat = await joinPartner(ada, "Pat Partner");
    const account = await ownedAccount(ada, pat, "Pat Agent");
    const pair = await makePair(ada, "Alpha", [ada, pat], []);
    expect((await asked(ada, "PUT", `/api/partner/pairs/${pair.id}/agents/${account.user.id}`, { picked: true })).status).toBe(200);
    const root = await write(ada, pair.peopleRoomId, "thread");
    const first = await write(pat, pair.peopleRoomId, `${mention(account.user)} look`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT following FROM partner_agent_follows")).toEqual([{ following: 1 }]));
    // A stop is remembered too: the follow ends, with no one to tell of it.
    await write(pat, pair.peopleRoomId, `${mention(account.user)} stop following`, root.id);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT following FROM partner_agent_follows")).toEqual([{ following: 0 }]));
    const tag = await write(pat, pair.peopleRoomId, `${mention(account.user)} look again`, root.id);
    expect(first.id).toBeTruthy();
    // Nothing is connected, so nothing is kept of the events, but the follow is.
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_events")).toEqual([{ n: 0 }]);
    await vi.waitFor(async () => expect(await workspaceSql("SELECT following FROM partner_agent_follows")).toEqual([{ following: 1 }]));
    const app = await connectApp(pat, "read write private", account.user.id);
    const cursor = await startAt(app, "message.mentioned");
    const follow = await write(pat, pair.peopleRoomId, "owner follows up after the connect", root.id);
    const { events } = await eventsAfter(app, "message.mentioned", cursor);
    expect(events.map(({ data }) => [data.messageId, data.followed])).toEqual([[follow.id, true]]);
    expect(tag.id).toBeTruthy();
  });
});

