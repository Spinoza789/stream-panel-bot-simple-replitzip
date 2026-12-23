import { useEffect, useState } from "react";
import { useListSiteLines, getListSiteLinesQueryKey, type ListSiteLinesParams, type SiteLine } from "@workspace/api-client-react";
import { Loader2, Search } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { errorMessage, toDate } from "@/lib/format";

const STATE: Record<SiteLine["state"], string> = { active: "bg-[#e6f6ec] text-[#18794e]", expiring: "bg-[#fff4e0] text-[#8a5a00]", expired: "bg-[#fde8e8] text-[#b42318]" };

/** Pick one of the site's own subscriptions or trials, to use its username and password somewhere else on the dashboard. */
export function LinePicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (line: SiteLine) => void }) {
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => { const timer = window.setTimeout(() => { setQ(typed.trim().slice(0, 80)); setPage(1); }, 300); return () => window.clearTimeout(timer); }, [typed]);
  const params: ListSiteLinesParams = { page, ...(q && { q }) };
  const list = useListSiteLines(params, { query: { enabled: open, queryKey: getListSiteLinesQueryKey(params), placeholderData: (previous) => previous } });
  const lines = list.data?.lines ?? [];

  return (
    <Dialog open={open} onOpenChange={(now) => { if (!now) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Choose a subscription</DialogTitle>
          <DialogDescription>Every subscription and trial this site has delivered. Picking one fills in its username and password.</DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder="Search by username, customer or reseller" aria-label="Search subscriptions"
            className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-3 text-sm outline-none focus:border-primary" data-testid="input-pick-line" />
        </div>
        <div className="max-h-[50vh] min-h-[160px] overflow-y-auto">
          {list.isLoading && <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
          {list.isError && <p className="py-6 text-sm text-[#b42318]" role="alert">{errorMessage(list.error)}</p>}
          {list.data && !lines.length && <p className="py-6 text-sm text-muted-foreground">{q ? "Nothing matches that search." : "No subscriptions or trials have been delivered yet."}</p>}
          <ul className="divide-y divide-border/60">
            {lines.map((line) => (
              <li key={line.key}>
                <button type="button" onClick={() => onPick(line)} className="flex w-full items-center justify-between gap-3 rounded-md px-2 py-2.5 text-left hover:bg-muted" data-testid={`button-pick-${line.username}`}>
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-sm font-medium">{line.username}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {[line.customer, line.seller && `via ${line.seller}`, line.kind === "trial" ? "Trial" : line.plan, `${line.connections} ${line.connections === 1 ? "connection" : "connections"}`].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize", STATE[line.state])}>{line.state}</span>
                    <span className="mt-1 block text-[11px] text-muted-foreground">{line.state === "expired" ? "ended" : "until"} {toDate(line.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        {list.data && list.data.pages > 1 && (
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{list.data.matched.toLocaleString()} lines · page {list.data.page} of {list.data.pages}</span>
            <span className="flex gap-3">
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="font-medium text-primary hover:underline disabled:opacity-40">Previous</button>
              <button type="button" disabled={page >= list.data.pages} onClick={() => setPage(page + 1)} className="font-medium text-primary hover:underline disabled:opacity-40">Next</button>
            </span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
