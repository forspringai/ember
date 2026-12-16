import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { OwnedAccount, PairAgent, PairView, PartnerPerson } from "@ember/protocol/partner";
import { FIELD_INPUT, Field } from "@/components/field";
import { cn } from "@/lib/utils";
import { createPair, ownedAccounts, pairAgents, pairs as fetchPairs, partnerPeople, pickAgent, unlinkPair } from "./api";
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
  const [accounts, setAccounts] = useState<OwnedAccount[]>([]);
  const [chosenAgents, setChosenAgents] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [listed, everyone, owned] = await Promise.all([fetchPairs(), partnerPeople(), ownedAccounts()]);
      setPairs(listed);
      setPeople(everyone);
      setAccounts(owned);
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
      // Only the agents of the people chosen are put in, and only those picked.
      const agentIds = accounts.filter((account) => chosen.has(account.owner.id) && chosenAgents.has(account.id)).map(({ id }) => id);
      await createPair(name.trim(), [...chosen], agentIds);
      setName("");
      setChosen(new Set());
      setChosenAgents(new Set());
    });
  };

  const toggleAgent = (id: string) =>
    setChosenAgents((now) => {
      const next = new Set(now);
      if (!next.delete(id)) next.add(id);
      return next;
    });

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
          <li key={pair.id} className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{pair.name}</span>
              <button type="button" disabled={busy} onClick={() => void attempt(() => unlinkPair(pair.id))} className={BUTTON}>
                Unlink {pair.name}
              </button>
            </div>
            <PairAgents pair={pair} onProblem={setProblem} />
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
        <fieldset className="flex flex-col gap-1">
          <legend className="text-sm font-medium">Agents to put in it</legend>
          {accounts
            .filter((account) => chosen.has(account.owner.id))
            .map((account) => (
              <label key={account.id} className="flex min-h-8 items-center gap-2 touch:min-h-11">
                <input type="checkbox" checked={chosenAgents.has(account.id)} onChange={() => toggleAgent(account.id)} />
                {account.name}
                <span className="text-xs text-muted-foreground">{account.owner.name}'s</span>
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

/** The agents a pair could take, each picked or not: an agent is in a pair's rooms only when picked here. */
function PairAgents({ pair, onProblem }: { pair: PairView; onProblem: (problem: string | null) => void }) {
  const [agents, setAgents] = useState<PairAgent[]>([]);
  useEffect(() => {
    let current = true;
    pairAgents(pair.id)
      .then((list) => current && setAgents(list))
      .catch(() => current && setAgents([]));
    return () => {
      current = false;
    };
  }, [pair.id]);
  const pick = async (agent: PairAgent) => {
    onProblem(null);
    try {
      await pickAgent(pair.id, agent.id, !agent.picked);
      setAgents(await pairAgents(pair.id));
    } catch (error) {
      onProblem(error instanceof Error ? error.message : "That didn't work");
    }
  };
  if (agents.length === 0) return null;
  return (
    <ul className="ms-3 flex flex-col gap-0.5">
      {agents.map((agent) => (
        <li key={agent.id}>
          <label className="flex min-h-8 items-center gap-2 touch:min-h-11">
            <input type="checkbox" checked={agent.picked} onChange={() => void pick(agent)} />
            {agent.name}
            <span className="text-xs text-muted-foreground">{agent.owner.name}'s, in {pair.name}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}
