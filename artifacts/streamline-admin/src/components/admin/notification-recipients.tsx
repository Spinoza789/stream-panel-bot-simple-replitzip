import { useEffect, useState } from "react";
import { useSearchAdminNotificationRecipients, type NotificationRecipient, type NotificationSubscriptionFilter } from "@workspace/api-client-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/format";

export function NotificationRecipients({ selected, onChange, subscriptionFilter }: {
  selected: NotificationRecipient[];
  onChange: (users: NotificationRecipient[]) => void;
  subscriptionFilter: NotificationSubscriptionFilter;
}) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => { setQuery(search.trim()); setPage(0); }, 250);
    return () => clearTimeout(timer);
  }, [search, subscriptionFilter]);
  const result = useSearchAdminNotificationRecipients({ q: query, page, subscriptionFilter });
  const ids = new Set(selected.map((u) => u.telegramId));
  const toggle = (user: NotificationRecipient) => {
    if (ids.has(user.telegramId)) onChange(selected.filter((u) => u.telegramId !== user.telegramId));
    else if (user.eligible && selected.length < 100) onChange([...selected, user]);
  };
  return (
    <div className="space-y-3 rounded-lg border border-border p-3" data-testid="recipient-picker">
      <label className="block text-sm font-medium" htmlFor="notification-recipient-search">Find specific users</label>
      <Input id="notification-recipient-search" value={search} onChange={(e) => setSearch(e.target.value)}
        maxLength={80} placeholder="Telegram ID or @username" data-testid="input-recipient-search" />
      <p className="text-xs text-muted-foreground">Choose up to 100 known bot users. No announcement opt-in is required. People who blocked the bot or have an inactive reseller account cannot be selected.</p>
      <div className="flex items-center justify-between text-xs">
        <span data-testid="selected-recipient-count">{selected.length} selected</span>
        {selected.length > 0 && <Button size="sm" variant="ghost" onClick={() => onChange([])}>Clear selection</Button>}
      </div>
      {selected.length > 0 && (
        <div className="flex max-h-36 flex-wrap gap-1 overflow-y-auto" aria-label="Selected recipients">
          {selected.map((user) => <button key={user.telegramId} type="button" onClick={() => toggle(user)}
            aria-label={`Remove ${user.username ? "@" + user.username : user.telegramId}`}
            className="max-w-full break-all rounded-md border border-border px-2 py-1 text-xs hover:bg-muted">
            {user.username ? "@" + user.username : user.telegramId} <span aria-hidden="true">×</span>
          </button>)}
        </div>
      )}
      {result.isError ? <div className="text-xs text-destructive" role="alert">{errorMessage(result.error)} <button type="button" className="underline" onClick={() => result.refetch()}>Retry</button></div>
        : result.isLoading ? <p className="text-xs text-muted-foreground">Finding users…</p>
        : !result.data?.items.length ? <p className="text-xs text-muted-foreground">No matching bot users.</p>
        : <div className="max-h-64 divide-y divide-border overflow-y-auto">
          {result.data.items.map((user) => (
            <label key={user.telegramId} className="flex items-start gap-2 py-2 text-sm">
              <input type="checkbox" className="mt-1" checked={ids.has(user.telegramId)}
                disabled={!ids.has(user.telegramId) && (!user.eligible || selected.length >= 100)}
                onChange={() => toggle(user)} data-testid={`recipient-${user.telegramId}`} />
              <span className="min-w-0 break-all">
                <span className="font-medium">{user.username ? "@" + user.username : "No username"}</span>
                <span className="ml-2 text-xs text-muted-foreground">{user.kind === "reseller" ? "Reseller" : "Customer"}</span>
                <span className="block text-xs text-muted-foreground">{user.telegramId}{!user.eligible ? " · " + user.reason : ""}</span>
              </span>
            </label>
          ))}
        </div>}
      <div className="flex justify-between">
        <Button size="sm" variant="outline" disabled={page === 0 || result.isFetching} onClick={() => setPage((p) => p - 1)}>Previous</Button>
        <Button size="sm" variant="outline" disabled={!result.data?.more || result.isFetching} onClick={() => setPage((p) => p + 1)}>Next</Button>
      </div>
    </div>
  );
}
