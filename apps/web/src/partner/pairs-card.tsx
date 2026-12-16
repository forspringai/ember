import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { PairView, PartnerPerson } from "@ember/protocol/partner";
import { FIELD_INPUT, Field } from "@/components/field";
import { cn } from "@/lib/utils";
import { createPair, pairs as fetchPairs, partnerPeople, unlinkPair } from "./api";
import { reloadPairs } from "./pairs";

// Pairs of rooms, for administrators (docs/forspring-layer.md): make a People room with its Agents tab
// for some people, whose agents join both rooms, and unlink one. Laid out as the partner card is.

const BUTTON = "inline-flex min-h-11 items-center justify-center rounded-[9px] border bg-background px-3.5 py-2.5 font-medium disabled:opacity-50";

/** `opened`: the Partners card is open, which is when the pairs are read, so a page that never opens it asks for nothing. */
export function PairsCard({ opened }: { opened: boolean }) {
  const [pairs, setPairs] = useState<PairView[]>([]);
  const [people, setPeople] = useState<PartnerPerson[]>([]);
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [listed, everyone] = await Promise.all([fetchPairs(), partnerPeople()]);
      setPairs(listed);
      setPeople(everyone);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Couldn't load pairs");
    }
  }, []);
  useEffect(() => {
    if (opened) void load();
  }, [opened, load]);

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      await Promise.all([load(), reloadPairs()]);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "That didn't work");
    } finally {
      setBusy(false);
    }
  };

  const make = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "" || chosen.size === 0) return;
    void attempt(async () => {
      await createPair(name.trim(), [...chosen]);
      setName("");
      setChosen(new Set());
    });
  };

  const toggle = (id: string) =>
    setChosen((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <section aria-labelledby="pairs-heading" className="mt-3 flex flex-col gap-3 border-t pt-3">
      <h3 id="pairs-heading" className="text-base font-semibold">
        Paired rooms
      </h3>
      <p className="text-[0.8em] text-muted-foreground max-md:text-[12px]">
        A pair is a People room with an Agents tab beside it. The people you pick and their agents are in both, and stay in step as people join and leave.
      </p>
      {problem && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      <ul className="flex flex-col gap-1.5">
        {pairs.map((pair) => (
          <li key={pair.id} className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate">{pair.name}</span>
            <button type="button" disabled={busy} onClick={() => void attempt(() => unlinkPair(pair.id))} className={BUTTON}>
              Unlink {pair.name}
            </button>
          </li>
        ))}
      </ul>
      <form onSubmit={make} className="flex flex-col gap-2">
        <Field id="pair_name" label="Name of the pair">
          <input id="pair_name" value={name} disabled={busy} onChange={(event) => setName(event.target.value)} className={cn("w-full border", FIELD_INPUT)} />
        </Field>
        <fieldset className="flex flex-col gap-1">
          <legend className="text-sm font-medium">People in it</legend>
          {people.map((person) => (
            <label key={person.id} className="flex min-h-8 items-center gap-2 touch:min-h-11">
              <input type="checkbox" checked={chosen.has(person.id)} onChange={() => toggle(person.id)} />
              {person.name}
              {person.partner && <span className="text-xs text-muted-foreground">partner</span>}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={busy || name.trim() === "" || chosen.size === 0} className={BUTTON}>
          Make the pair
        </button>
      </form>
    </section>
  );
}
