import { beforeEach, describe, expect, it } from "vitest";
import { as } from "./partner-support";
import { world } from "./partner-pairs-support";
import { api, freshDeploy, type Session } from "./support";

// A DM with an agent (an account that belongs to a person) is its owner's alone: nobody else can put it in a DM,
// the server leaves it out whoever asks (docs/forspring-layer.md).

beforeEach(async () => {
  await freshDeploy();
});

async function direct(session: Session, userIds: string[]): Promise<string[]> {
  const response = await api("/api/directs", { method: "POST", headers: { ...as(session), "Content-Type": "application/json" }, body: JSON.stringify({ userIds }) });
  expect(response.status, await response.clone().text()).toBeLessThan(300);
  const { room } = (await response.json()) as { room: { members: Array<{ id: string }> } };
  return room.members.map(({ id }) => id).sort();
}

describe("DMs with an agent", () => {
  it("are its owner's alone", async () => {
    const { ada, bea, pat, cos, beaAgent, patAgent } = await world();
    // The owner may, 1:1.
    expect(await direct(bea, [beaAgent.agent.user.id])).toEqual([bea.user.id, beaAgent.agent.user.id].sort());
    expect(await direct(pat, [patAgent.agent.user.id])).toEqual([pat.user.id, patAgent.agent.user.id].sort());
    // Nobody else, an administrator included: the agent is left out of the DM.
    expect(await direct(bea, [cos.agent.user.id])).toEqual([bea.user.id]);
    expect(await direct(ada, [beaAgent.agent.user.id])).toEqual([ada.user.id]);
    expect(await direct(pat, [cos.agent.user.id])).toEqual([pat.user.id]);
    // And never in a group: the owner and someone else.
    expect(await direct(bea, [beaAgent.agent.user.id, ada.user.id])).toEqual([bea.user.id, ada.user.id].sort());
  });
});
