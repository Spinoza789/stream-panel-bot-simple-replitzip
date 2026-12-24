import { useState, type FormEvent } from "react";
import { Link } from "wouter";
import { useListSiteLines, getListSiteLinesQueryKey, type ListSiteLinesParams, type SiteLine, type SiteLineTotals } from "@workspace/api-client-react";
import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink, ListChecks, Search, X } from "lucide-react";
import { AdminShell } from "@/components/admin/shell";
import { useAdminReady } from "@/components/admin/access";
import { accountText } from "@/components/admin/subscriptions";
import { Bar, CopyId, EmptyState, ErrorState, PageHeader, Panel } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { errorMessage, toDate } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";

type Kind = NonNullable<ListSiteLinesParams["kind"]>;
type State = NonNullable<ListSiteLinesParams["state"]>;
type View = { q: string; kind: Kind | ""; state: State | ""; page: number };

const KIND_TABS: { kind: Kind | ""; label: string; total: keyof SiteLineTotals }[] = [
  { kind: "", label: "Everything", total: "everything" },
  { kind: "subscription", label: "Subscriptions", total: "subscriptions" },
  { kind: "trial", label: "Trials", total: "trials" },
];
const STATE_TABS: { state: State | ""; label: string; total: keyof SiteLineTotals }[] = [
  { state: "", label: "Any state", total: "everything" },
  { state: "active", label: "Active", total: "active" },
  { state: "expiring", label: "Ending within 7 days", total: "expiring" },
  { state: "expired", label: "Expired", total: "expired" },
];
const STATE_STYLE: Record<SiteLine["state"], string> = {
  active: "bg-[#e6f6ec] text-[#18794e]",
  expiring: "bg-[#fff3d6] text-[#8a5a00]",
  expired: "bg-[#fde8e8] text-[#b42318]",
};
const STATE_NAME: Record<SiteLine["state"], string> = { active: "Active", expiring: "Ending soon", expired: "Expired" };

function Tab({ on, onClick, label, total, testId }: { on: boolean; onClick: () => void; label: string; total?: number; testId: string }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on} data-testid={testId}
      className={cn("rounded-full border px-3 py-1.5 text-sm transition-colors", on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-foreground hover:bg-muted")}>
      {label}{total !== undefined && <span className={cn("num ml-1.5 text-xs", on ? "opacity-80" : "text-muted-foreground")}>{total}</span>}
    </button>
  );
}

function Expiry({ line }: { line: SiteLine }) {
  const when = toDate(line.expiresAt);
  const hours = (line.expiresAt - Date.now() / 1000) / 3600;
  const left = hours <= 0 ? "" : hours < 48 ? `${Math.max(1, Math.round(hours))}h left` : `${Math.round(hours / 24)} days left`;
  return (
    <div className="whitespace-nowrap">
      <div className="num">{when.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}</div>
      <div className="text-xs text-muted-foreground">{when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}{left && ` · ${left}`}</div>
    </div>
  );
}

function RowActions({ line, panelUrl }: { line: SiteLine; panelUrl: string }) {
  const { toast } = useToast();
  const [done, setDone] = useState(false);
  const copy = () => navigator.clipboard
    .writeText(accountText({ username: line.username, password: line.password, connections: line.connections, expiresAt: line.expiresAt }))
    .then(() => { setDone(true); setTimeout(() => setDone(false), 1800); })
    .catch(() => toast({ title: "Could not copy", description: "Your browser blocked the clipboard.", variant: "destructive" }));
  return (
    <div className="flex justify-end gap-1.5">
      <button type="button" onClick={copy} title="Copy username, password, connections and expiry date" aria-label="Copy account details"
        data-testid={`button-copy-${line.key}`} className="grid h-8 w-8 place-items-center rounded-md bg-primary text-primary-foreground hover:opacity-90">
        {done ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
      </button>
      {panelUrl && /^\d+$/.test(line.panelId) && (
        <a href={`${panelUrl}/lines/edit/${line.panelId}`} target="_blank" rel="noopener noreferrer" title="Open this line on the panel" aria-label="Open this line on the panel"
          data-testid={`link-panel-${line.key}`} className="grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground hover:text-foreground">
          <ExternalLink className="h-4 w-4" />
        </a>
      )}
    </div>
  );
}

function OurLines() {
  usePageMeta("Our lines", "Every subscription and trial sold through this site.");
  const ready = useAdminReady();
  const [typed, setTyped] = useState("");
  const [view, setView] = useState<View>({ q: "", kind: "", state: "", page: 1 });
  const change = (next: Partial<View>) => setView((old) => ({ ...old, page: 1, ...next }));
  const params: ListSiteLinesParams = { page: view.page, ...(view.q && { q: view.q }), ...(view.kind && { kind: view.kind }), ...(view.state && { state: view.state }) };
  const list = useListSiteLines(params, { query: { enabled: ready, queryKey: getListSiteLinesQueryKey(params), refetchInterval: 30_000, placeholderData: (previous) => previous } });
  const data = list.data;
  const submit = (e: FormEvent) => { e.preventDefault(); change({ q: typed.trim().slice(0, 80) }); };
  const clear = () => { setTyped(""); change({ q: "" }); };
  const filtered = Boolean(view.q || view.kind || view.state);

  return (
    <>
      <PageHeader
        title="Our lines"
        description="Every subscription and trial sold through this site, taken from this site's own records."
        actions={data?.panelUrl ? (
          <Button variant="outline" asChild>
            <a href={`${data.panelUrl}/lines`} target="_blank" rel="noopener noreferrer" data-testid="link-open-panel"><ExternalLink className="mr-1.5 h-4 w-4" /> Open panel</a>
          </Button>
        ) : undefined}
      />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        {KIND_TABS.map((tab) => <Tab key={tab.label} on={view.kind === tab.kind} onClick={() => change({ kind: tab.kind })} label={tab.label} total={data?.totals[tab.total]} testId={`tab-kind-${tab.kind || "all"}`} />)}
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {STATE_TABS.map((tab) => <Tab key={tab.label} on={view.state === tab.state} onClick={() => change({ state: tab.state })} label={tab.label} total={tab.state ? data?.totals[tab.total] : undefined} testId={`tab-state-${tab.state || "any"}`} />)}
        <form onSubmit={submit} className="ml-auto flex w-full gap-2 sm:w-auto">
          <div className="relative grow sm:w-72">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder="Username, customer, reseller or order ID" aria-label="Search lines" data-testid="input-search-lines"
              className="h-9 w-full rounded-md border border-input bg-background pl-8 pr-8 text-sm outline-none focus:border-primary" />
            {(typed || view.q) && <button type="button" onClick={clear} aria-label="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>}
          </div>
          <Button type="submit" variant="outline" data-testid="button-search-lines">Search</Button>
        </form>
      </div>

      {list.isError && !data ? (
        <ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} />
      ) : (
        <Panel flush>
          {!data ? (
            <div className="space-y-3 p-4">{[0, 1, 2, 3, 4].map((i) => <Bar key={i} className="h-9 w-full" />)}</div>
          ) : data.lines.length === 0 ? (
            <EmptyState icon={<ListChecks className="h-5 w-5" />} title={filtered ? "Nothing matches" : "No lines yet"}>
              {filtered ? "Try a different search or filter." : "Subscriptions and trials appear here as soon as this site delivers them."}
            </EmptyState>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[980px] text-sm" data-testid="table-our-lines">
                <thead>
                  <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-2.5 font-medium">ID</th>
                    <th className="px-3 py-2.5 font-medium">Username</th>
                    <th className="px-3 py-2.5 font-medium">Password</th>
                    <th className="px-3 py-2.5 font-medium">Type</th>
                    <th className="px-3 py-2.5 font-medium">Expires</th>
                    <th className="px-3 py-2.5 text-center font-medium">Con</th>
                    <th className="px-3 py-2.5 font-medium">Customer</th>
                    <th className="px-3 py-2.5 font-medium">Sold by</th>
                    <th className="px-4 py-2.5" />
                  </tr>
                </thead>
                <tbody>
                  {data.lines.map((line) => (
                    <tr key={line.key} className="border-b border-border/60 last:border-0 hover:bg-muted/40" data-testid={`row-line-${line.key}`}>
                      <td className="num px-4 py-2.5 text-muted-foreground">{line.panelId || "—"}</td>
                      <td className="px-3 py-2.5 font-medium"><CopyId value={line.username} label="Username" /></td>
                      <td className="px-3 py-2.5">{line.password ? <CopyId value={line.password} label="Password" /> : "—"}</td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold", line.kind === "trial" ? "bg-[#ede9fe] text-[#5b21b6]" : "bg-[#e0edff] text-[#1d4ed8]")}>{line.kind === "trial" ? "Trial" : "Subscription"}</span>
                          <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-semibold", STATE_STYLE[line.state])}>{STATE_NAME[line.state]}</span>
                        </div>
                        {line.kind === "subscription" && <div className="mt-0.5 text-xs text-muted-foreground">{line.plan}</div>}
                      </td>
                      <td className="px-3 py-2.5"><Expiry line={line} /></td>
                      <td className="num px-3 py-2.5 text-center">{line.connections}</td>
                      <td className="px-3 py-2.5">
                        <div>{line.customer || "—"}</div>
                        {line.orderId && <Link href={`/orders/${line.orderId}`} className="text-xs font-medium text-primary hover:underline">Order {line.orderId.slice(0, 8)}</Link>}
                      </td>
                      <td className="px-3 py-2.5">{line.seller ? <span>Reseller {line.seller}</span> : <span className="text-muted-foreground">This site</span>}</td>
                      <td className="px-4 py-2.5"><RowActions line={line} panelUrl={data.panelUrl} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data && data.matched > 0 && (
            <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 text-sm text-muted-foreground">
              <span data-testid="text-lines-matched">{data.matched} {data.matched === 1 ? "line" : "lines"}{filtered ? ` of ${data.totals.everything}` : ""}</span>
              {data.pages > 1 && (
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" disabled={data.page <= 1} onClick={() => setView((old) => ({ ...old, page: data.page - 1 }))} aria-label="Previous page"><ChevronLeft className="h-4 w-4" /></Button>
                  <span className="num">Page {data.page} of {data.pages}</span>
                  <Button size="sm" variant="outline" disabled={data.page >= data.pages} onClick={() => setView((old) => ({ ...old, page: data.page + 1 }))} aria-label="Next page"><ChevronRight className="h-4 w-4" /></Button>
                </div>
              )}
            </div>
          )}
        </Panel>
      )}
    </>
  );
}

// The list is a child of AdminShell: "owner access confirmed" is only known inside it.
export default function OurLinesPage() {
  return <AdminShell><OurLines /></AdminShell>;
}
