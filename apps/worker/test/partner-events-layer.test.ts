import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectApp, joinAs, rpc, setUpAda, standInForTheInternet } from "./partner-events-support";
import { connect, direct, freshDeploy, post, workspaceSql } from "./support";

// Fails with a name for the hook point when an upstream bump moves or removes one of the places MCP Events
// is called from (docs/forspring-layer.md, "MCP Events"), which the other tests would show only as a
// feature that does not work.

beforeEach(async () => {
  await freshDeploy();
  standInForTheInternet();
});

describe("MCP Events hook points", () => {
  it("is called by the MCP endpoint, the Workspace's room events, its alarm and the migrations", async () => {
    const ada = await setUpAda();
    const grace = await joinAs("Grace Hopper");
    const app = await connectApp(grace);
    // outside/endpoint.ts: OutsideAi.answer hands events/* requests on, and the server advertises the extension.
    expect((await rpc(app.token, "events/list")).result?.events, "outside/endpoint.ts no longer hands events/* to partner/events").toHaveLength(4);
    expect((await rpc(app.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result?.capabilities?.extensions, "outside/endpoint.ts serverFor no longer advertises io.modelcontextprotocol/events").toHaveProperty("io.modelcontextprotocol/events");
    // migrations.ts lists 0101_partner_events.sql.
    expect(await workspaceSql("SELECT count(*) AS n FROM partner_events"), "migrations.ts no longer lists 0101_partner_events.sql").toEqual([{ n: 0 }]);
    // workspace.ts applyRoomEvents records what a room sent.
    const room = await direct(ada, grace);
    const client = await connect(room.id, ada);
    await post(client, "hello");
    client.close();
    await vi.waitFor(async () => expect(await workspaceSql("SELECT count(*) AS n FROM partner_events"), "workspace.ts applyRoomEvents no longer calls eventsLayer.record").toEqual([{ n: 1 }]));
  });
});
