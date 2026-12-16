import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FollowingAgents, PairTabs, reloadPairs, useWithoutAgentsTabs } from "./pairs";

// The web side of the paired rooms (docs/forspring-layer.md): the two tabs, the Agents tab left out of the
// sidebar, and who follows a thread, with the button that stops them.

const pair = { id: "agents-1", name: "Alpha", peopleRoomId: "people-1", agentsRoomId: "agents-1" };

/** Answers the requests the pairs make, from `answers` by path and method. */
function serve(answers: Record<string, unknown>) {
  const fetched = vi.fn(async (path: string, init?: RequestInit) => {
    const answer = answers[`${init?.method ?? "GET"} ${path}`];
    return answer === undefined ? new Response("{}", { status: 404 }) : Response.json(answer);
  });
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

beforeEach(async () => {
  serve({ "GET /api/partner/pairs": { pairs: [] } });
  await reloadPairs();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PairTabs", () => {
  it("shows People and Agents on both rooms of a pair, with the open one current, and nothing elsewhere", async () => {
    serve({ "GET /api/partner/pairs": { pairs: [pair] } });
    await act(() => reloadPairs());
    const { rerender } = render(<PairTabs roomId="people-1" />);
    expect(screen.getByRole("link", { name: "People" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("href", "/rooms/agents-1");
    rerender(<PairTabs roomId="agents-1" />);
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "People" })).toHaveAttribute("href", "/rooms/people-1");
    rerender(<PairTabs roomId="elsewhere" />);
    expect(screen.queryByRole("link", { name: "People" })).toBeNull();
  });

  it("shows nothing while there are no pairs, or when they can't be read", async () => {
    serve({});
    await act(() => reloadPairs());
    render(<PairTabs roomId="people-1" />);
    expect(screen.queryByRole("navigation")).toBeNull();
  });
});

describe("useWithoutAgentsTabs", () => {
  it("leaves the Agents tab of a pair out of a room list", async () => {
    serve({ "GET /api/partner/pairs": { pairs: [pair] } });
    await act(() => reloadPairs());
    function List() {
      const rooms = useWithoutAgentsTabs([{ id: "people-1" }, { id: "agents-1" }, { id: "general" }]);
      return <p>{rooms.map(({ id }) => id).join(",")}</p>;
    }
    render(<List />);
    expect(screen.getByText("people-1,general")).toBeInTheDocument();
  });
});

describe("FollowingAgents", () => {
  const follows = { follows: [{ agent: { id: "a", name: "Pat Agent" }, owner: { id: "o", name: "Pat" }, following: true, everyone: false, lastActivityAt: "2026-12-16T10:00:00.000Z" }] };

  it("says which agent follows the thread, and stops them with the button", async () => {
    const fetched = serve({ "GET /api/partner/pairs": { pairs: [pair] }, "GET /api/partner/follows/people-1/t1": follows, "DELETE /api/partner/follows/people-1/t1": { stopped: 1 } });
    await act(() => reloadPairs());
    render(<FollowingAgents roomId="people-1" threadId="t1" />);
    expect(await screen.findByText(/Pat Agent follows this thread, waking for its owner/)).toBeInTheDocument();
    fetched.mockImplementation(async (path: string, init?: RequestInit) => Response.json(init?.method === "DELETE" ? { stopped: 1 } : { follows: [{ ...follows.follows[0], following: false }] }));
    await userEvent.click(screen.getByRole("button", { name: "Stop following" }));
    await waitFor(() => expect(screen.queryByText(/Pat Agent follows this thread/)).toBeNull());
    expect(fetched).toHaveBeenCalledWith("/api/partner/follows/people-1/t1", expect.objectContaining({ method: "DELETE" }));
  });

  it("says whose agent follows it, in the follow bar", async () => {
    serve({ "GET /api/partner/pairs": { pairs: [pair] }, "GET /api/partner/follows/people-1/t1": follows });
    await act(() => reloadPairs());
    render(<FollowingAgents roomId="people-1" threadId="t1" />);
    expect(await screen.findByRole("img", { name: "agent of Pat" })).toBeInTheDocument();
  });

  it("lets the owner wake the agent for everyone's messages, and back to the owner's only", async () => {
    const fetched = serve({ "GET /api/partner/pairs": { pairs: [pair] }, "GET /api/partner/follows/people-1/t1": follows });
    await act(() => reloadPairs());
    render(<FollowingAgents roomId="people-1" threadId="t1" />);
    await screen.findByText(/waking for its owner's messages only/);
    fetched.mockImplementation(async (path: string, init?: RequestInit) => Response.json(init?.method === "PUT" ? { updated: 1 } : { follows: [{ ...follows.follows[0], everyone: true }] }));
    await userEvent.click(screen.getByRole("button", { name: "Wake for everyone" }));
    expect(await screen.findByText(/waking for everyone's messages/)).toBeInTheDocument();
    expect(fetched).toHaveBeenCalledWith("/api/partner/follows/people-1/t1", expect.objectContaining({ method: "PUT", body: JSON.stringify({ everyone: true }) }));
  });

  it("shows nothing for a room that is no People tab, or a thread nobody follows", async () => {
    serve({ "GET /api/partner/pairs": { pairs: [pair] }, "GET /api/partner/follows/people-1/t2": { follows: [] } });
    await act(() => reloadPairs());
    const { container } = render(<FollowingAgents roomId="people-1" threadId="t2" />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    cleanup();
    const other = render(<FollowingAgents roomId="general" threadId="t1" />);
    expect(other.container).toBeEmptyDOMElement();
  });
});
