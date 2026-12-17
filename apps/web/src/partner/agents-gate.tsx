import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { MAIN_ACTION } from "@/components/workspace/unsaved-changes";
import { usePairs } from "./pairs";

// The Agents tab of a pair is the agents' room, which people may read but should not write in by mistake
// (docs/forspring-layer.md, "The agents' room"). Its composer is closed for people: a line says whose room it
// is, and one button opens the composer for as long as the person stays in that room. Agents post through
// Outside AI, not through this composer, so nothing changes for them.

const TEXT = {
  da: { line: "Agenternes rum. Folk kan læse med.", open: "Skriv til agenterne" },
  en: { line: "The agents' room. People can read along.", open: "Write to the agents" },
};

/** The words in the person's language: Danish for a Danish browser, English otherwise. */
export const wordsFor = (language: string = typeof navigator === "undefined" ? "en" : navigator.language) => (language.toLowerCase().startsWith("da") ? TEXT.da : TEXT.en);

// Which agents rooms the person has opened the composer of, and how many places (the room, its open thread)
// are showing each. A room is closed again once the last place showing it is gone.
const opened = new Set<string>();
const showing = new Map<string, number>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

/** Opens the composer of agents room `roomId` for as long as the person stays in it. */
export function openAgentsComposer(roomId: string) {
  opened.add(roomId);
  changed();
}

/** Closes every agents composer the person opened, for a test, or a sign-out. */
export function closeAgentsComposers() {
  opened.clear();
  showing.clear();
  changed();
}

/**
 * `children`, the composer, for a room that isn't an agents room. For one, a line says it is the agents' room,
 * and the composer is behind a button that opens it.
 */
export function AgentsComposerGate({ roomId, children }: { roomId: string; children: ReactNode }) {
  const isAgents = usePairs().some((pair) => pair.agentsRoomId === roomId);
  const open = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => opened.has(roomId),
  );
  useEffect(() => {
    if (!isAgents) return;
    showing.set(roomId, (showing.get(roomId) ?? 0) + 1);
    return () => {
      const left = (showing.get(roomId) ?? 1) - 1;
      if (left > 0) {
        showing.set(roomId, left);
        return;
      }
      showing.delete(roomId);
      if (opened.delete(roomId)) changed();
    };
  }, [isAgents, roomId]);
  if (!isAgents) return children;
  const words = wordsFor();
  return (
    <>
      <p className="px-4 pt-2 text-sm text-muted-foreground">{words.line}</p>
      {open ? (
        children
      ) : (
        <div className="px-4 pt-2 pb-4">
          <button type="button" onClick={() => openAgentsComposer(roomId)} className={MAIN_ACTION}>
            {words.open}
          </button>
        </div>
      )}
    </>
  );
}
