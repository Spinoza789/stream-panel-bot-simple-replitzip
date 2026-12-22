import { useEffect, useState, type FormEvent } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useListPanelLines, getListPanelLinesQueryKey, useRefreshPanelLines, type ListPanelLinesFilter, type PanelLine } from "@workspace/api-client-react";
import { AlertTriangle, Check, Copy, ExternalLink, RefreshCw, Search, Server } from "lucide-react";
import { AdminShell } from "@/components/admin/shell";
import { useAdminReady } from "@/components/admin/access";
import { accountText } from "@/components/admin/subscriptions";
import { Bar, CopyId, EmptyState, ErrorState, PageHeader, Panel } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";
import { errorMessage, relativeTime, toDate } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";

type Filter = "" | ListPanelLinesFilter;
const FILTERS: { value: Filter; label: string; count: "all" | "active" | "expiring" | "expired" | "disabled" }[] = [
  { value: "", label: "All", count: "all" },
  { value: "active", label: "Active", count: "active" },
  { value: "expiring", label: "Almost expired", count: "expiring" },
  { value: "expired", label: "Expired", count: "expired" },
  { value: "disabled", label: "Disabled", count: "disabled" },
];

function daysLeft(expiresAt: number) {
  return Math.ceil((expiresAt - Date.now() / 1000) / 86400);
}
function expiryText(expiresAt: number) {
  const d = toDate(expiresAt);
  const two = (n: number) => String(n).padStart(2, "0");
  return { date: `${two(d.getDate())}-${two(d.getMonth() + 1)}-${d.getFullYear()}`, time: `${two(d.getHours())}:${two(d.getMinutes())}` };
}

function StateBadge({ line }: { line: PanelLine }) {
  if (line.state === "expired") return <span className="rounded-full bg-[#e5484d] px-2 py-0.5 text-[11px] font-semibold text-white">EXPIRED</span>;
  if (line.state === "expiring") return <span className="rounded-full bg-[#3b9fd8] px-2 py-0.5 text-[11px] font-semibold text-white">ALMOST EXPIRED</span>;
  if (line.state === "disabled") return <span className="rounded-full bg-muted-foreground px-2 py-0.5 text-[11px] font-semibold text-background">DISABLED</span>;
  return null;
}

function Source({ line }: { line: PanelLine }) {
  if (line.source === "reseller") return <span className="text-xs text-muted-foreground">Reseller {line.kind === "trial" ? "trial" : "subscription"}</span>;
  return <Link href={`/orders/${line.orderId}`} className="text-xs font-medium text-primary hover:underline">{line.source === "trial" ? "Trial" : "Order"} {line.orderId.slice(0, 8)}…</Link>;
}

function CopyLine({ line }: { line: PanelLine }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(accountText({ username: line.username, password: line.password, connections: line.connections, expiresAt: line.expiresAt }));
      setCopied(true); setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ title: "Could not copy", description: "Your browser blocked the clipboard.", variant: "destructive" });
    }
  };
  return (
    <button onClick={copy} title="Copy username, password, connections and expiry date" aria-label="Copy account details" data-testid={`button-copy-line-${line.ref}`}
      className="grid h-8 w-8 place-items-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90">
      {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
    </button>
  );
}

export default function PanelLinesPage() {
  usePageMeta("Panel lines", "The subscriptions and trials sold here, as they stand on the panel.");
  const ready = useAdminReady();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("");
  const [kind, setKind] = useState<"" | "paid" | "trial">("");
  const [page, setPage] = useState(1);
  const params = { ...(q ? { q } : {}), ...(filter ? { filter } : {}), ...(kind ? { kind } : {}), page };
  const list = useListPanelLines(params, { query: { enabled: ready, queryKey: getListPanelLinesQueryKey(params), refetchInterval: 15_000, retry: false, placeholderData: (prev) => prev } });
  const refresh = useRefreshPanelLines();
  const d = list.data;

  useEffect(() => { setPage(1); }, [q, filter, kind]);
  const search = (e: FormEvent) => { e.preventDefault(); setQ(typed.trim().slice(0, 80)); };
  const ask = () => refresh.mutate({ data: {} }, {
    onSuccess: () => { toast({ title: "Refreshing from the panel", description: "The list updates here in a few seconds." }); qc.invalidateQueries({ queryKey: getListPanelLinesQueryKey() }); },
    onError: (e) => toast({ title: "Could not refresh", description: errorMessage(e), variant: "destructive" }),
  });

  return (
    <AdminShell>
      <PageHeader
        title="Panel lines"
        description={d ? (d.checkedAt ? <>Every subscription and trial sold through this site, from this site's own records. Watching, speed, notes and IP were read from the panel {relativeTime(d.checkedAt)}.</> : "Every subscription and trial sold through this site, from this site's own records.") : "Subscriptions and trials sold through this site, from this site's own records."}
        actions={
          <div className="flex gap-2">
            {d?.panelUrl && <Button variant="outline" asChild><a href={d.panelUrl + "/lines"} target="_blank" rel="noopener noreferrer" data-testid="link-open-panel"><ExternalLink className="mr-1.5 h-4 w-4" /> Open panel</a></Button>}
            <Button onClick={ask} disabled={refresh.isPending || !!d?.refreshing || (d ? !d.live : true)} data-testid="button-refresh-lines">
              <RefreshCw className={cn("mr-1.5 h-4 w-4", (refresh.isPending || d?.refreshing) && "animate-spin")} /> {d?.refreshing ? "Refreshing…" : "Refresh"}
            </Button>
          </div>
        }
      />
      {d?.problem && (
        <div className="mb-4 flex gap-3 rounded-lg border border-[#e8b86b] bg-[#fff5e4] p-3 text-sm text-[#5e4200]" data-testid="text-lines-problem">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">The panel could not be read {d.problemAt ? relativeTime(d.problemAt) : "last time"}</p>
            <p>{d.problem}. {d.checkedAt ? "Live details below are from the last successful read." : "Your subscriptions are still listed below, without live details."} It is tried again every 10 minutes, or press Refresh.</p>
          </div>
        </div>
      )}
      <Panel flush>
        <div className="flex flex-col gap-3 border-b border-border p-3 lg:flex-row lg:items-center">
          <form onSubmit={search} role="search" className="relative lg:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input value={typed} onChange={(e) => { setTyped(e.target.value); if (!e.target.value) setQ(""); }} maxLength={80} placeholder="Search users…" aria-label="Search lines" data-testid="input-search-lines"
              className="h-9 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          </form>
          <div className="flex flex-wrap gap-1.5">
            {([["", "Everything"], ["paid", "Subscriptions"], ["trial", "Trials"]] as const).map(([value, label]) => (
              <button key={value} onClick={() => setKind(value)} data-testid={`kind-lines-${value || "all"}`}
                className={cn("rounded-full border px-3 py-1 text-xs font-medium transition-colors", kind === value ? "border-foreground bg-foreground text-background" : "border-border text-muted-foreground hover:text-foreground")}>
                {label}{d && value ? ` · ${value === "trial" ? d.counts.trials : d.counts.subscriptions}` : ""}
              </button>
            ))}
            <span className="mx-1 hidden w-px self-stretch bg-border sm:block" />
            {FILTERS.map((f) => (
              <button key={f.value} onClick={() => setFilter(f.value)} data-testid={`filter-lines-${f.value || "all"}`}
                className={cn("rounded-full border px-3 py-1 text-xs font-medium transition-colors", filter === f.value ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
                {f.label}{d ? ` · ${d.counts[f.count]}` : ""}
              </button>
            ))}
          </div>
        </div>
        {list.isError ? (
          <div className="p-4"><ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>
        ) : d && d.lines.length === 0 ? (
          <div className="p-6"><EmptyState icon={<Server className="h-5 w-5" />} title={d.counts.all ? "No lines match" : "No subscriptions or trials yet"}>{d.counts.all ? "Try a different search or filter." : "They appear here as soon as an order or trial has been delivered."}</EmptyState></div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1180px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2.5 font-medium">ID</th>
                  <th className="px-3 py-2.5 font-medium">Username</th>
                  <th className="px-3 py-2.5 font-medium">Password</th>
                  <th className="px-3 py-2.5 font-medium">Expire date</th>
                  <th className="px-3 py-2.5 font-medium">Notes</th>
                  <th className="px-3 py-2.5 font-medium">Speed</th>
                  <th className="px-3 py-2.5 font-medium">Con</th>
                  <th className="px-3 py-2.5 font-medium">Watching</th>
                  <th className="px-3 py-2.5 font-medium">Ip</th>
                  <th className="px-3 py-2.5 font-medium">Customer</th>
                  <th className="px-3 py-2.5 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {!d && Array.from({ length: 6 }).map((_, i) => (
                  <tr key={i} className="border-b border-border last:border-0">{Array.from({ length: 11 }).map((_, j) => <td key={j} className="px-3 py-3.5 first:px-4"><Bar className="h-3.5" /></td>)}</tr>
                ))}
                {d?.lines.map((line) => {
                  const exp = line.expiresAt ? expiryText(line.expiresAt) : null;
                  const left = line.expiresAt ? daysLeft(line.expiresAt) : 0;
                  return (
                    <tr key={line.ref} data-testid={`row-line-${line.ref}`} className="border-b border-border align-top last:border-0">
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">{line.id || "—"}</td>
                      <td className="px-3 py-3">
                        <div className="flex items-center gap-2">
                          <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", line.watching > 0 ? "bg-[#2fa66a]" : "bg-[#e5484d]")} title={line.watching > 0 ? "Watching now" : "Not watching"} />
                          <CopyId value={line.username} label="Username" />
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1 empty:hidden">
                          {line.isp && <span className="rounded-full bg-[#2f9e9e] px-2 py-0.5 text-[11px] font-semibold text-white">ISP: {line.isp}</span>}
                          {line.kind === "trial" && <span className="rounded-full border border-border px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">TRIAL</span>}
                          <StateBadge line={line} />
                          {!line.onPanel && d.checkedAt > 0 && <span className="rounded-full border border-[#e8b86b] bg-[#fff5e4] px-2 py-0.5 text-[11px] font-semibold text-[#5e4200]" title="The last panel read did not contain this login">NOT ON PANEL</span>}
                        </div>
                      </td>
                      <td className="px-3 py-3">{line.password ? <CopyId value={line.password} label="Password" /> : "—"}</td>
                      <td className="px-3 py-3">
                        {exp ? (
                          <>
                            <div className="num">{exp.date}</div>
                            <div className="num text-muted-foreground">{exp.time}</div>
                            {left > 0 && <span className="mt-1 inline-block rounded-full bg-[#5b6470] px-2 py-0.5 text-[11px] font-medium text-white">{left} {left === 1 ? "day" : "days"} left</span>}
                          </>
                        ) : "—"}
                      </td>
                      <td className="max-w-[180px] px-3 py-3 text-xs"><span className="line-clamp-3 break-words" title={line.notes}>{line.notes || "—"}</span></td>
                      <td className="px-3 py-3 text-xs">{line.speed || "—"}</td>
                      <td className="px-3 py-3 num">{line.watching}/{line.connections || "—"}</td>
                      <td className="max-w-[180px] px-3 py-3 text-xs"><span className="line-clamp-2 break-words" title={line.stream}>{line.stream || "—"}</span></td>
                      <td className="px-3 py-3 font-mono text-xs">{line.ip || "—"}</td>
                      <td className="max-w-[200px] px-3 py-3"><div className="truncate text-xs font-medium" title={line.customer}>{line.customer || "—"}</div><Source line={line} /></td>
                      <td className="px-3 py-3">
                        <div className="flex gap-1.5">
                          <CopyLine line={line} />
                          {d.panelUrl && /^[0-9]+$/.test(line.id) && (
                            <a href={`${d.panelUrl}/lines/edit/${line.id}`} target="_blank" rel="noopener noreferrer" title="Open this line on the panel" aria-label="Open on the panel"
                              className="grid h-8 w-8 place-items-center rounded-md border border-border text-muted-foreground transition-colors hover:text-foreground">
                              <ExternalLink className="h-4 w-4" />
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {d && d.pages > 1 && (
          <div className="flex items-center justify-between border-t border-border p-3 text-sm">
            <span className="text-muted-foreground">{d.total} lines · page {d.page} of {d.pages}</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={d.page <= 1} onClick={() => setPage(d.page - 1)} data-testid="button-lines-prev">Previous</Button>
              <Button variant="outline" size="sm" disabled={d.page >= d.pages} onClick={() => setPage(d.page + 1)} data-testid="button-lines-next">Next</Button>
            </div>
          </div>
        )}
      </Panel>
    </AdminShell>
  );
}
