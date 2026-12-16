import { beforeEach, describe, expect, it } from "vitest";
import { as, joinMember, joinPartner, setUp } from "./partner-support";
import { api, freshDeploy, workspaceSql } from "./support";

// A partner picks no username: whether one is taken would tell them whether someone they can't see has it
// (docs/forspring-layer.md). Their name, bio and website are theirs as before; everyone else's username is unchanged.

beforeEach(async () => {
  await freshDeploy();
});

const patch = (session: Parameters<typeof as>[0], body: unknown) =>
  api("/api/users/me/profile", { method: "PATCH", headers: { ...as(session), "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("A partner's username", () => {
  it("is refused the same way whether it is taken or free, and their name still changes", async () => {
    const ada = await setUp();
    const bea = await joinMember("Bea Member");
    const pat = await joinPartner(ada, "Pat Partner");
    expect((await patch(bea, { username: "bea" })).status).toBe(200);
    const taken = await patch(pat, { username: "bea" });
    const free = await patch(pat, { username: "nobody-has-this" });
    expect([taken.status, free.status]).toEqual([422, 422]);
    expect(await taken.text()).toBe(await free.text());
    expect(await workspaceSql("SELECT username FROM users WHERE id = ?", pat.user.id)).toEqual([{ username: null }]);
    expect((await patch(pat, { name: "Pat P" })).status).toBe(200);
    // An ordinary member's username is unchanged: free ones work, taken ones are refused as before.
    expect((await patch(bea, { username: "beatrice" })).status).toBe(200);
    expect((await patch(ada, { username: "beatrice" })).status).toBe(422);
  });
});
