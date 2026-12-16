import { useCallback, useEffect, useState, type FormEvent } from "react";
import { emailAddressesIn } from "@ember/protocol";
import type { OwnedAccount, PartnerPerson } from "@ember/protocol/partner";
import { FIELD_INPUT, Field } from "@/components/field";
import { cn } from "@/lib/utils";
import { PairsCard } from "./pairs-card";
import { createAccount, invitePartners, ownedAccounts, partnerPeople, setPartner } from "./api";

// Partners and accounts that belong to people, for administrators (docs/forspring-layer.md): invite
// people as partners, mark or unmark someone, and make accounts an AI app connects as, with the person
// each belongs to. Laid out as the other cards of Membership are.

const BUTTON = "inline-flex min-h-11 items-center justify-center rounded-[9px] border bg-background px-3.5 py-2.5 font-medium disabled:opacity-50";
const NOTE = "text-[0.8em] text-muted-foreground max-md:text-[12px]";

export function PartnerCard() {
  const [people, setPeople] = useState<PartnerPerson[]>([]);
  const [accounts, setAccounts] = useState<OwnedAccount[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [addresses, setAddresses] = useState("");
  const [invited, setInvited] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [ownerId, setOwnerId] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [listed, owned] = await Promise.all([partnerPeople(), ownedAccounts()]);
      setPeople(listed);
      setAccounts(owned);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Couldn't load partners");
    }
  }, []);
  const [opened, setOpened] = useState(false);
  // Read once the card is opened, so a page that never needs it asks for nothing.
  useEffect(() => {
    if (opened) void load();
  }, [opened, load]);

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
      await load();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "That didn't work");
    } finally {
      setBusy(false);
    }
  };

  const invite = (event: FormEvent) => {
    event.preventDefault();
    const { emailAddresses } = emailAddressesIn(addresses);
    if (emailAddresses.length === 0) return;
    void attempt(async () => {
      const { outcomes } = await invitePartners(emailAddresses);
      setInvited(outcomes.map((outcome) => ("member" in outcome ? `${outcome.emailAddress} is a member already` : (outcome.link ?? `${outcome.emailAddress} invited`))).join("\n"));
      setAddresses("");
    });
  };

  const make = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "" || ownerId === "") return;
    void attempt(async () => {
      await createAccount(name.trim(), ownerId);
      setName("");
    });
  };

  return (
    <details onToggle={(event) => event.currentTarget.open && setOpened(true)} className="rounded-[10px] border bg-surface px-[2ch] py-4 text-start max-md:px-3">
    <summary className="cursor-pointer text-base font-semibold">Partners and their agents</summary>
    <section aria-labelledby="partners-heading" className="mt-3 flex flex-col gap-3">
      <div>
        <h2 id="partners-heading" className="sr-only">
          Partners and their agents
        </h2>
        <p className={NOTE}>A partner is in only the rooms you put them in, and sees only the people who share a room with them. An agent account belongs to a person and is kept apart as they are.</p>
      </div>
      {problem && (
        <p role="alert" className="text-negative">
          {problem}
        </p>
      )}
      <form onSubmit={invite} className="flex flex-col items-start gap-3">
        <div className="w-full">
          <Field id="partner_email_addresses" label="Invite as partners">
            <textarea
              id="partner_email_addresses"
              rows={2}
              autoComplete="off"
              spellCheck={false}
              placeholder="ann@example.com"
              value={addresses}
              disabled={busy}
              onChange={(event) => setAddresses(event.target.value)}
              className={cn("w-full border placeholder:text-muted-foreground", FIELD_INPUT, "resize-y")}
            />
          </Field>
        </div>
        <button type="submit" disabled={busy} className={BUTTON}>
          Invite as partners
        </button>
        {invited && <pre className="max-w-full overflow-x-auto text-[0.8em] whitespace-pre-wrap">{invited}</pre>}
      </form>
      <ul className="flex flex-col">
        {people.map((person) => (
          <li key={person.id} className="flex min-h-11 items-center gap-3 border-b py-1">
            <span className="flex-1">{person.name}</span>
            <label className="flex items-center gap-[1ch]">
              <input type="checkbox" checked={person.partner} disabled={busy || !person.partner} onChange={(event) => void attempt(() => setPartner(person.id, event.target.checked))} className="size-4 accent-foreground" />
              <span>Partner</span>
            </label>
          </li>
        ))}
      </ul>
      <h3 className="font-semibold">Agent accounts</h3>
      <ul className="flex flex-col">
        {accounts.map((account) => (
          <li key={account.id} className="flex min-h-11 items-center gap-3 border-b py-1">
            <span className="flex-1">{account.name}</span>
            <span className={NOTE}>
              {account.owner.name}'s{account.partner ? ", partner" : ""}
            </span>
          </li>
        ))}
      </ul>
      <form onSubmit={make} className="flex flex-col items-start gap-3">
        <Field id="agent_account_name" label="Agent account's name">
          <input id="agent_account_name" value={name} disabled={busy} onChange={(event) => setName(event.target.value)} className={cn("w-full border", FIELD_INPUT)} />
        </Field>
        <Field id="agent_account_owner" label="Belongs to">
          <select id="agent_account_owner" value={ownerId} disabled={busy} onChange={(event) => setOwnerId(event.target.value)} className={cn("w-full border", FIELD_INPUT)}>
            <option value="">Choose a person</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </Field>
        <button type="submit" disabled={busy} className={BUTTON}>
          Make agent account
        </button>
      </form>
      <PairsCard opened={opened} />
    </section>
    </details>
  );
}
