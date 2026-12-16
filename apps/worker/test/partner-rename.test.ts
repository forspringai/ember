import { beforeEach, describe, expect, it } from "vitest";
import { as } from "./partner-support";
import { world } from "./partner-pairs-support";
import { api, freshDeploy, workspaceSql } from "./support";

// An administrator names an account that belongs to a person: a display name and a username, so '@' finds it by the username
// whatever it is called (docs/forspring-layer.md).

beforeEach(async () => {
  await freshDeploy();
});

const rename = (session: Parameters<typeof as>[0], id: string, body: unknown) =>
  api(`/api/partner/accounts/${encodeURIComponent(id)}`, { method: "PUT", headers: { ...as(session), "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("Renaming an account that belongs to a person", () => {
  it("sets a name and a username in one call, which '@' finds the account by", async () => {
    const { ada, cos } = await world();
    const id = cos.agent.user.id;
    const response = await rename(ada, id, { name: "Peters Chief of Staff agent", username: "cos" });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(((await response.json()) as { account: { name: string } }).account.name).toBe("Peters Chief of Staff agent");
    expect(await workspaceSql("SELECT name, username FROM users WHERE id = ?", id)).toEqual([{ name: "Peters Chief of Staff agent", username: "cos" }]);
    // '@cos' finds it by the username, and the mention prompt shows the new name.
    const found = await (await api("/api/autocompletable/users?query=cos", { headers: as(ada) })).text();
    expect(found).toContain("Peters Chief of Staff agent");
    // Typing the name finds it too.
    expect(await (await api("/api/autocompletable/users?query=Chief", { headers: as(ada) })).text()).toContain("Peters Chief of Staff agent");
  });

  it("refuses everyone but an administrator, a person's own account, a taken or invalid username, and a refused name", async () => {
    const { ada, bea, pat, cos, beaAgent } = await world();
    expect((await rename(bea, beaAgent.agent.user.id, { name: "Mine now" })).status).toBe(403);
    expect((await rename(pat, cos.agent.user.id, { name: "Mine now" })).status).toBe(403);
    expect((await rename(ada, bea.user.id, { name: "A person" })).status).toBe(404);
    expect((await rename(ada, "nobody", { name: "x" })).status).toBe(404);
    expect((await rename(ada, cos.agent.user.id, {})).status).toBe(422);
    expect((await rename(ada, cos.agent.user.id, { username: "Not Valid!" })).status).toBe(422);
    expect((await rename(ada, cos.agent.user.id, { username: "cos" })).status).toBe(200);
    // The username is now taken, by another account, a person, and ember.
    expect((await rename(ada, beaAgent.agent.user.id, { username: "cos" })).status).toBe(422);
    expect((await rename(ada, beaAgent.agent.user.id, { username: "ember" })).status).toBe(422);
    // An empty username removes it.
    expect((await rename(ada, cos.agent.user.id, { username: "" })).status).toBe(200);
    expect(await workspaceSql("SELECT username FROM users WHERE id = ?", cos.agent.user.id)).toEqual([{ username: null }]);
  });
});
