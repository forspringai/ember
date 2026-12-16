import { useEffect, useState } from "react";
import type { OwnedAccount } from "@ember/protocol/partner";
import { ownedAccounts } from "./api";

// "Connect as" on the Outside AI page: you, or an account that belongs to you, which the app then acts
// as and sees what it sees (docs/forspring-layer.md). Nothing shows without such an account.

/** The accounts the person can connect an app as, once known. */
export function useConnectableAccounts(ready: boolean): OwnedAccount[] {
  const [accounts, setAccounts] = useState<OwnedAccount[]>([]);
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    ownedAccounts().then(
      (found) => !stopped && setAccounts(found),
      () => undefined,
    );
    return () => void (stopped = true);
  }, [ready]);
  return accounts;
}

interface Props {
  accounts: OwnedAccount[];
  me: string;
  value: string;
  disabled: boolean;
  onChange: (accountId: string) => void;
}

export function ConnectAs({ accounts, me, value, disabled, onChange }: Props) {
  if (accounts.length === 0) return null;
  return (
    <label className="flex flex-col gap-1">
      <span className="font-medium">Connect as</span>
      <select value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} className="min-h-9 rounded-[9px] border bg-background px-2 touch:min-h-11">
        <option value="">{me} (you)</option>
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.name}, {account.owner.name}'s agent
          </option>
        ))}
      </select>
    </label>
  );
}
