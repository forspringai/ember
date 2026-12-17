import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentsComposerGate, closeAgentsComposers, wordsFor } from "./agents-gate";
import { reloadPairs } from "./pairs";

// The agents' room's composer (docs/forspring-layer.md, "The agents' room"): closed for people until one click.

const pair = { id: "agents-1", name: "Alpha", peopleRoomId: "people-1", agentsRoomId: "agents-1" };

const composer = () => screen.queryByRole("textbox", { name: "Composer" });
const Composer = () => <div role="textbox" aria-label="Composer" />;

beforeEach(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ pairs: [pair] })),
  );
  vi.stubGlobal("navigator", { language: "en-US" });
  await reloadPairs();
});

afterEach(() => {
  cleanup();
  closeAgentsComposers();
  vi.unstubAllGlobals();
});

describe("AgentsComposerGate", () => {
  it("shows a People room's composer as it is, with no line or button", () => {
    render(
      <AgentsComposerGate roomId="people-1">
        <Composer />
      </AgentsComposerGate>,
    );
    expect(composer()).toBeInTheDocument();
    expect(screen.queryByText(/The agents' room/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("closes an agents room's composer behind a line and a button, and one click opens it", async () => {
    render(
      <AgentsComposerGate roomId="agents-1">
        <Composer />
      </AgentsComposerGate>,
    );
    expect(await screen.findByText("The agents' room. People can read along.")).toBeInTheDocument();
    expect(composer()).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Write to the agents" }));
    expect(composer()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Write to the agents" })).not.toBeInTheDocument();
  });

  it("closes it again once the person has left the room", async () => {
    const view = render(
      <AgentsComposerGate roomId="agents-1">
        <Composer />
      </AgentsComposerGate>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Write to the agents" }));
    expect(composer()).toBeInTheDocument();
    view.unmount();
    render(
      <AgentsComposerGate roomId="agents-1">
        <Composer />
      </AgentsComposerGate>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Write to the agents" })).toBeInTheDocument());
    expect(composer()).not.toBeInTheDocument();
  });

  it("opens the room's composer and its open thread's together, and keeps it open while either is showing", async () => {
    const room = render(
      <AgentsComposerGate roomId="agents-1">
        <Composer />
      </AgentsComposerGate>,
    );
    const thread = render(
      <AgentsComposerGate roomId="agents-1">
        <Composer />
      </AgentsComposerGate>,
    );
    await userEvent.click((await screen.findAllByRole("button", { name: "Write to the agents" }))[0]!);
    expect(screen.getAllByRole("textbox", { name: "Composer" })).toHaveLength(2);
    thread.unmount();
    expect(screen.getAllByRole("textbox", { name: "Composer" })).toHaveLength(1);
    await act(async () => room.unmount());
  });

  it("says it in Danish for a Danish browser", () => {
    expect(wordsFor("da-DK")).toEqual({ line: "Agenternes rum. Folk kan læse med.", open: "Skriv til agenterne" });
    expect(wordsFor("sv").open).toBe("Write to the agents");
  });
});

// The tripwire for the hooks: the room and its thread panel wrap their composers in the gate.
describe("the hooks", () => {
  it.each(["room-view.tsx", "thread-panel.tsx"])("%s wraps its composer in <AgentsComposerGate>", (file) => {
    const source = readFileSync(resolve(__dirname, "../components/workspace", file), "utf8");
    expect(source, `UPSTREAM SYNC: ${file} no longer wraps its Composer in <AgentsComposerGate> (docs/forspring-layer.md, The agents' room)`).toMatch(/<AgentsComposerGate roomId=\{room\.id\}>\s*<Composer/);
  });
});
