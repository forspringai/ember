import { Fragment, useEffect, useMemo, useState } from "react";
import type { PairView, ThreadFollow } from "@ember/protocol/partner";
import { PageLink } from "@/components/page-link";
import { roomPath } from "@/hooks/use-route";
import { cn } from "@/lib/utils";
import { AgentOfTag } from "./agent-of";
import { pairs as fetchPairs, setFollowEveryone, stopFollowing, threadFollows } from "./api";

// Paired rooms in the web app (docs/forspring-layer.md): the People | Agents tabs in a room's header, the
// Agents tab kept out of the sidebar (it is a tab, not a room to find), and who follows a thread, with the
// button that stops them. The Worker decides who may do what; these only show it.

let known: PairView[] = [];
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Reads the pairs again, for whoever has made or unlinked one. */
export function reloadPairs(): Promise<void> {
  loading = fetchPairs()
    .then((list) => {
      known = list;
    })
    .catch(() => {
      // Nothing to show is the same as no pairs: a page without them works as it always did.
    })
    .finally(() => listeners.forEach((listener) => listener()));
  return loading;
}

/** The pairs of rooms this person is in, read once. */
export function usePairs(): PairView[] {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion((version) => version + 1);
    listeners.add(listener);
    if (loading === null) void reloadPairs();
    return () => void listeners.delete(listener);
  }, []);
  return known;
}

/** `rooms` without the Agents tabs of pairs, which are reached from their People room. */
export function useWithoutAgentsTabs<T extends { id: string }>(rooms: T[]): T[] {
  const agents = usePairs();
  return useMemo(() => (agents.length === 0 ? rooms : rooms.filter(({ id }) => !agents.some((pair) => pair.agentsRoomId === id))), [rooms, agents]);
}

const TAB = "rounded-full px-3 py-1 text-sm font-medium whitespace-nowrap";

/** The two tabs of a pair's header, People and Agents, or nothing for a room that is in no pair. */
export function PairTabs({ roomId }: { roomId: string }) {
  const pair = usePairs().find((candidate) => candidate.peopleRoomId === roomId || candidate.agentsRoomId === roomId);
  if (!pair) return null;
  const onAgents = pair.agentsRoomId === roomId;
  return (
    <nav aria-label={`${pair.name} tabs`} className="flex shrink-0 items-center gap-0.5 rounded-full border bg-surface p-0.5">
      <PageLink href={roomPath(pair.peopleRoomId)} aria-current={onAgents ? undefined : "page"} className={cn(TAB, !onAgents && "bg-background shadow-xs", onAgents && "text-muted-foreground hover:text-foreground")}>
        People
      </PageLink>
      <PageLink href={roomPath(pair.agentsRoomId)} aria-current={onAgents ? "page" : undefined} className={cn(TAB, onAgents && "bg-background shadow-xs", !onAgents && "text-muted-foreground hover:text-foreground")}>
        Agents
      </PageLink>
    </nav>
  );
}

/** Which agents follow the thread of a People room, and a button for their owner to stop them. */
export function FollowingAgents({ roomId, threadId }: { roomId: string; threadId: string }) {
  const pair = usePairs().find((candidate) => candidate.peopleRoomId === roomId);
  const [follows, setFollows] = useState<ThreadFollow[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const paired = pair !== undefined;
  useEffect(() => {
    if (!paired) return;
    let current = true;
    threadFollows(roomId, threadId)
      .then((list) => current && setFollows(list))
      .catch(() => current && setFollows([]));
    return () => {
      current = false;
    };
  }, [paired, roomId, threadId]);
  const active = follows.filter(({ following }) => following);
  if (!paired || active.length === 0) return null;
  const stop = async () => {
    setProblem(null);
    try {
      await stopFollowing(roomId, threadId);
      setFollows(await threadFollows(roomId, threadId));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "That didn't work");
    }
  };
  const everyone = active.every((follow) => follow.everyone);
  const setMode = async () => {
    setProblem(null);
    try {
      await setFollowEveryone(roomId, threadId, !everyone);
      setFollows(await threadFollows(roomId, threadId));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "That didn't work");
    }
  };
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-surface px-5 py-2 text-sm max-md:px-3">
      <span className="min-w-0 text-muted-foreground">
        {active.map(({ agent, owner }, index) => (
          <Fragment key={agent.id}>
            {index > 0 && ", "}
            {agent.name}
            <AgentOfTag user={agent} owner={owner} />
          </Fragment>
        ))}{" "}
        follows this thread, waking for {everyone ? "everyone's messages" : "its owner's messages only"}
      </span>
      <button type="button" onClick={() => void setMode()} className="min-h-8 cursor-pointer rounded-[9px] border bg-background px-2.5 font-medium touch:min-h-11">
        {everyone ? "Owner only" : "Wake for everyone"}
      </button>
      <button type="button" onClick={() => void stop()} className="min-h-8 cursor-pointer rounded-[9px] border bg-background px-2.5 font-medium touch:min-h-11">
        Stop following
      </button>
      {problem && <span className="text-destructive">{problem}</span>}
    </div>
  );
}
