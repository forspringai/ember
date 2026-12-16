import type { DirectoryUser, Me } from "@ember/protocol";
import { describe, expect, it } from "vitest";
import { peopleMatching } from "./directs";

// The New direct message picker offers an agent (an account that belongs to a person) only to its owner (docs/forspring-layer.md).

const person = (id: string, name: string, extra: Partial<DirectoryUser> = {}) => ({ id, name, status: "active", ...extra }) as DirectoryUser;
const owner = person("u1", "Ada");
const stranger = person("u2", "Bea");
const agent = person("a1", "Ada Agent", { owner: { id: "u1", name: "Ada" } });
const meAs = (user: DirectoryUser) => ({ id: user.id, administrator: false }) as Me;

describe("Who the New direct message picker offers", () => {
  it("offers an agent to its owner, and to no one else", () => {
    const everyone = [owner, stranger, agent];
    expect(peopleMatching(everyone, meAs(owner), "").map((p) => p.name)).toEqual(["Ada Agent", "Bea"]);
    expect(peopleMatching(everyone, meAs(stranger), "").map((p) => p.name)).toEqual(["Ada"]);
    // An administrator included: the agent is its owner's.
    expect(peopleMatching(everyone, { ...meAs(stranger), administrator: true } as Me, "").map((p) => p.name)).toEqual(["Ada"]);
  });
});
