import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListAdminTickets, getListAdminTicketsQueryKey, useGetAdminTicket, getGetAdminTicketQueryKey,
  useReplyAdminTicket, useSetAdminTicketStatus, getGetAdminOverviewQueryKey,
  type ListAdminTicketsParams, type AdminTicket, type AdminOrder, type AdminTicketDetail,
} from "@workspace/api-client-react";
import { AlertTriangle, ChevronLeft, ChevronRight, ExternalLink, LifeBuoy, MessageSquarePlus, Search, X } from "lucide-react";
import { NewTicketDialog } from "@/components/admin/create";
import { AdminShell } from "@/components/admin/shell";
import { LIVE, useAdminReady } from "@/components/admin/access";
import { Bar, CopyId, EmptyState, ErrorState, PageHeader, Panel, StatusBadge } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { errorMessage, formatDateTime, relativeTime } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";
import { cn } from "@/lib/utils";

type Status = NonNullable<ListAdminTicketsParams["status"]>;
const TABS: { key: Status; label: string }[] = [
  { key: "open", label: "Needs reply" },
  { key: "answered", label: "Answered" },
  { key: "closed", label: "Closed" },
  { key: "all", label: "All" },
];

function tone(status: AdminTicket["status"]) {
  return status === "open" ? "attention" : status === "answered" ? "success" : "neutral";
}
function who(t: AdminTicket) {
  return t.username ? "@" + t.username : "ID " + t.telegramId;
}

function TicketsList() {
  usePageMeta("Tickets", "Support tickets from the bot and the reseller panel. Answers are stored on the ticket and sent to the customer in Telegram.");
  const ready = useAdminReady();
  const qc = useQueryClient();
  const [status, setStatus] = useState<Status>("open");
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(()=>new URLSearchParams(location.search).get("ticket"));
  const [creating, setCreating] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { setQ(text.trim().slice(0, 80)); setPage(1); }, 300);
    return () => clearTimeout(timer.current);
  }, [text]);
  const params: ListAdminTicketsParams = { status, page };
  if (q) params.q = q;
  const list = useListAdminTickets(params, { query: { enabled: ready, queryKey: getListAdminTicketsQueryKey(params), placeholderData: (p) => p, ...LIVE } });
  const d = list.data;
  const counts = d?.counts;
  return (
    <>
      <PageHeader title="Tickets" description="Customers and resellers open tickets from the bot's Contact support button or the panel's Support page. Reply here or by replying to the Telegram notification; either way it lands on the ticket and in the customer's chat. Use New ticket to message a customer or reseller first."
        actions={<Button onClick={() => setCreating(true)} data-testid="button-new-ticket"><MessageSquarePlus className="mr-1.5 h-4 w-4" /> New ticket</Button>} />
      <Panel flush>
        <div className="flex flex-col gap-3 p-3 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-wrap gap-1">
            {TABS.map((t) => {
              const n = counts ? (t.key === "all" ? counts.open + counts.answered + counts.closed : counts[t.key]) : undefined;
              return (
                <button key={t.key} onClick={() => { setStatus(t.key); setPage(1); setOpen(null); }} data-testid={`tab-tickets-${t.key}`}
                  className={cn("rounded-lg px-2.5 py-1.5 text-[13px] font-medium transition-colors", status === t.key ? "bg-[#f1f1f1] text-foreground dark:bg-white/10" : "text-muted-foreground hover:text-foreground")}>
                  {t.label}{n !== undefined && <span className={cn("ml-1.5 rounded-md px-1.5 py-px text-[11px] font-semibold", t.key === "open" && n ? "bg-[#ffd79d] text-[#5e4200]" : "bg-[#e3e3e3] text-foreground dark:bg-white/10")}>{n}</span>}
                </button>
              );
            })}
          </div>
          <div className="relative w-full md:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={text} maxLength={80} onChange={(e) => setText(e.target.value)} placeholder="Ticket number, username or Telegram ID" className="h-8 pl-8 pr-8 text-[13px]" data-testid="input-ticket-search" />
            {text && <button className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" onClick={() => setText("")} aria-label="Clear"><X className="h-4 w-4" /></button>}
          </div>
        </div>
        {list.isError ? (
          <div className="p-4"><ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>
        ) : d && d.items.length === 0 ? (
          <EmptyState icon={<LifeBuoy className="h-5 w-5" />} title={q ? "No tickets match" : status === "open" ? "Nothing waiting for a reply" : "No tickets here"}>
            {q ? "Try the ticket number, a username or a Telegram ID." : "New tickets from the bot and the reseller panel appear here, and you also get a Telegram notification."}
          </EmptyState>
        ) : (
          <>
          <ul className={cn("divide-y divide-border border-t border-border transition-opacity md:hidden", list.isFetching && list.isPlaceholderData ? "opacity-60" : "")}>
            {list.isLoading && Array.from({ length: 3 }).map((_, i) => <li key={i} className="space-y-2 p-4"><Bar className="h-4 w-1/2" /><Bar className="h-3.5 w-3/4" /></li>)}
            {!list.isLoading && d?.items.map((t) => (
              <li key={t.id}>
                <div role="button" tabIndex={0} onClick={() => setOpen(t.id)} onKeyDown={(e) => { if (e.key === "Enter") setOpen(t.id); }} data-testid={`row-ticket-${t.id}`}
                  className="cursor-pointer space-y-1.5 p-4 transition-colors active:bg-[#f1f1f1] dark:active:bg-white/10">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0"><div className="truncate text-[15px] font-semibold">{who(t)}</div><div className="text-xs text-muted-foreground">{t.topicLabel} · {t.reseller ? "Reseller" : "Customer"} · <span className="font-mono">{t.id}</span></div></div>
                    <StatusBadge status={t.status === "open" ? "needs reply" : t.status} tone={tone(t.status)} />
                  </div>
                  <p className="line-clamp-2 text-sm"><span className="text-muted-foreground">{t.lastSender === "support" ? "You: " : ""}</span>{t.preview}</p>
                  <div className="text-xs text-muted-foreground">{t.messages} message{t.messages === 1 ? "" : "s"} · {relativeTime(t.updatedAt)}</div>
                </div>
              </li>
            ))}
          </ul>
          <div className={cn("hidden overflow-x-auto transition-opacity md:block", list.isFetching && list.isPlaceholderData ? "opacity-60" : "")}>
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs font-medium text-muted-foreground">
                  <th className="px-4 py-2 font-medium">Ticket</th>
                  <th className="px-3 py-2 font-medium">From</th>
                  <th className="px-3 py-2 font-medium">Last message</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Updated</th>
                </tr>
              </thead>
              <tbody>
                {list.isLoading && Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i} className="border-b border-border last:border-0">{Array.from({ length: 5 }).map((_, j) => <td key={j} className="px-3 py-3 first:px-4"><Bar className="h-3.5" /></td>)}</tr>
                ))}
                {!list.isLoading && d?.items.map((t) => (
                  <tr key={t.id} onClick={() => setOpen(t.id)} data-testid={`row-ticket-${t.id}`} className="cursor-pointer border-b border-border transition-colors last:border-0 hover:bg-[#f7f7f7] dark:hover:bg-white/5">
                    <td className="px-4 py-2.5"><div className="font-medium">{t.topicLabel}</div><div className="font-mono text-[11px] text-muted-foreground">{t.id}</div></td>
                    <td className="px-3 py-2.5"><div className="font-medium">{who(t)}</div><div className="text-xs text-muted-foreground">{t.reseller ? "Reseller" : "Customer"} · via {t.channel === "web" ? "web panel" : "bot"}</div></td>
                    <td className="max-w-[320px] px-3 py-2.5"><div className="truncate"><span className="text-muted-foreground">{t.lastSender === "support" ? "You: " : ""}</span>{t.preview}</div><div className="text-xs text-muted-foreground">{t.messages} message{t.messages === 1 ? "" : "s"}</div></td>
                    <td className="px-3 py-2.5"><StatusBadge status={t.status === "open" ? "needs reply" : t.status} tone={tone(t.status)} /></td>
                    <td className="px-3 py-2.5 whitespace-nowrap"><div className="num">{formatDateTime(t.updatedAt)}</div><div className="text-xs text-muted-foreground">{relativeTime(t.updatedAt)}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
        {d && (d.more || page > 1) && (
          <div className="flex items-center justify-end gap-1 border-t border-border px-4 py-2.5 text-sm">
            <Button variant="outline" size="icon" className="h-8 w-8" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><ChevronLeft className="h-4 w-4" /></Button>
            <span className="num px-2 text-muted-foreground">Page {page}</span>
            <Button variant="outline" size="icon" className="h-8 w-8" disabled={!d.more} onClick={() => setPage((p) => p + 1)}><ChevronRight className="h-4 w-4" /></Button>
          </div>
        )}
      </Panel>
      <NewTicketDialog open={creating} onClose={() => setCreating(false)} onOpened={(r) => { setStatus("all"); setPage(1); setOpen(r.ticket.id); }} />
      {open && <TicketDialog id={open} onClose={() => { setOpen(null); qc.invalidateQueries({ queryKey: getListAdminTicketsQueryKey() }); }} />}
    </>
  );
}

const EXPLORERS: Record<string, string> = {
  ethereum: "https://etherscan.io/tx/",
  solana: "https://solscan.io/tx/",
  bitcoin: "https://mempool.space/tx/",
};

function orderHref(id: string) {
  return `${import.meta.env.BASE_URL.replace(/\/$/, "")}/orders/${id}`;
}

function TxidLine({ txid, network, note }: { txid: string; network?: string; note?: string }) {
  const explorer = network ? EXPLORERS[network] : undefined;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
      <span className="text-muted-foreground">{note ?? "TXID"}</span>
      <CopyId value={txid} label="TXID" short />
      {explorer && /^[A-Za-z0-9]+$/.test(txid) && <a href={explorer + txid} target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline">Explorer</a>}
    </div>
  );
}

/** The customer's orders beside the conversation, so a payment question can be answered without leaving the ticket. */
function TicketOrders({ d }: { d: AdminTicketDetail }) {
  return (
    <div className="space-y-4 text-sm" data-testid="panel-ticket-orders">
      {d.mentionedTxids.length > 0 && (
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">TXIDs in this ticket</h3>
          <ul className="space-y-2">
            {d.mentionedTxids.map((m) => (
              <li key={m.txid} className="rounded-lg border border-border bg-card p-2.5">
                <TxidLine txid={m.txid} network={m.txid.startsWith("0x") ? "ethereum" : undefined} />
                <p className="mt-1 text-xs text-muted-foreground">
                  {m.orders.length === 0 ? "Not on any order yet." : <>On order {m.orders.map((oid, i) => (
                    <span key={oid}>{i > 0 && ", "}<a href={orderHref(oid)} target="_blank" rel="noopener noreferrer" className="font-mono font-medium text-foreground underline">{oid.slice(0, 8)}…</a></span>
                  ))}</>}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Orders ({d.orders.length})</h3>
        {d.orders.length === 0 ? <p className="text-xs text-muted-foreground">This customer has no orders.</p> : (
          <ul className="space-y-2">
            {d.orders.map((o: AdminOrder) => (
              <li key={o.id} className="rounded-lg border border-border bg-card p-2.5" data-testid={`ticket-order-${o.id}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-medium">{o.plan || "—"}</div>
                    <div className="num text-xs text-muted-foreground">{formatDateTime(o.createdAt)}</div>
                  </div>
                  <StatusBadge status={o.status} />
                </div>
                {o.kind !== "trial" && <div className="num mt-1 text-xs"><span className="font-mono">{o.amount}</span> <span className="font-medium">{o.symbol}</span> <span className="text-muted-foreground">· {o.network}</span></div>}
                <div className="mt-1 space-y-0.5">
                  {o.txid ? <TxidLine txid={o.txid} network={o.network} />
                    : o.rejectedTxid ? <TxidLine txid={o.rejectedTxid} network={o.network} note="Rejected TXID" />
                    : o.kind !== "trial" && <div className="text-xs text-muted-foreground">TXID: none submitted</div>}
                  {o.txidSharedWith.length > 0 && <div className="flex items-center gap-1 text-xs font-medium text-[#5e4200]"><AlertTriangle className="h-3 w-3" /> Duplicate TXID</div>}
                </div>
                <a href={orderHref(o.id)} target="_blank" rel="noopener noreferrer" className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
                  <span className="font-mono">{o.id.slice(0, 8)}…</span> Open order <ExternalLink className="h-3 w-3" />
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function TicketDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useGetAdminTicket(id, { query: { queryKey: getGetAdminTicketQueryKey(id), refetchInterval: 20000 } });
  const reply = useReplyAdminTicket();
  const setStatus = useSetAdminTicketStatus();
  const [body, setBody] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);
  const d = q.data;
  useEffect(() => { endRef.current?.scrollIntoView({ block: "end" }); }, [d?.messages.length]);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: getGetAdminTicketQueryKey(id) });
    qc.invalidateQueries({ queryKey: getListAdminTicketsQueryKey() });
    qc.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
  };
  const send = (e: FormEvent) => {
    e.preventDefault();
    const text = body.trim();
    if (!text) return;
    reply.mutate({ id, data: { body: text } }, {
      onSuccess: (v) => { toast({ title: v.delivered === false ? "Saved, but Telegram could not deliver it" : "Reply sent", description: v.delivered === false ? "The customer may have blocked the bot. They can still read it in the web panel." : undefined }); setBody(""); refresh(); },
    });
  };
  const toggle = () => {
    if (!d) return;
    const next = d.ticket.status === "closed" ? "open" : "closed";
    setStatus.mutate({ id, data: { status: next } }, { onSuccess: () => { toast({ title: next === "closed" ? "Ticket closed" : "Ticket reopened" }); refresh(); } });
  };
  const t = d?.ticket;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex max-h-[90dvh] max-w-5xl flex-col overflow-hidden p-0">
        <DialogHeader className="border-b border-border px-5 pb-3 pt-5">
          <DialogTitle className="flex flex-wrap items-center gap-2">{t ? t.topicLabel : "Ticket"} <span className="font-mono text-sm font-normal text-muted-foreground">{id}</span>{t && <StatusBadge status={t.status === "open" ? "needs reply" : t.status} tone={tone(t.status)} />}</DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {t && <>
              <span>{who(t)}{t.reseller ? " · reseller" : ""} · via {t.channel === "web" ? "web panel" : "bot"}</span>
              <CopyId value={String(t.telegramId)} label="Telegram ID" />
              <span>opened {formatDateTime(t.createdAt)}</span>
            </>}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="min-h-[120px] flex-1 overflow-y-auto bg-[#f7f7f7] px-5 py-4 dark:bg-black/20">
          {q.isError && <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} />}
          {!d ? <div className="space-y-2"><Bar className="h-4" /><Bar className="h-4 w-2/3" /></div> : (
            <div className="flex flex-col gap-2.5">
              {d.messages.map((m) => (
                <div key={m.id} className={cn("max-w-[85%] rounded-xl px-3 py-2 text-sm shadow-sm", m.sender === "support" ? "self-end bg-[#303030] text-white dark:bg-[#e3e3e3] dark:text-[#1a1a1a]" : "self-start bg-card")}>
                  <div className={cn("mb-0.5 text-[11px]", m.sender === "support" ? "opacity-70" : "text-muted-foreground")}>{m.sender === "support" ? "You" : who(d.ticket)} · {formatDateTime(m.createdAt)}</div>
                  <div className="whitespace-pre-wrap break-words">{m.body}</div>
                </div>
              ))}
              <div ref={endRef} />
            </div>
          )}
        </div>
        <form onSubmit={send} className="border-t border-border px-5 py-3">
          <Textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} rows={3} placeholder={t?.status === "closed" ? "Replying reopens the ticket and notifies the customer" : "Write your answer. It is sent to the customer in Telegram."} className="text-sm" data-testid="input-ticket-reply" />
          {reply.isError && <p className="mt-2 text-xs text-destructive">{errorMessage(reply.error)}</p>}
          {setStatus.isError && <p className="mt-2 text-xs text-destructive">{errorMessage(setStatus.error)}</p>}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <Button type="button" variant="outline" size="sm" disabled={!t || setStatus.isPending} onClick={toggle} data-testid="button-ticket-toggle">{t?.status === "closed" ? "Reopen" : "Close ticket"}</Button>
            <Button type="submit" size="sm" disabled={reply.isPending || !body.trim()} data-testid="button-ticket-send">{reply.isPending ? "Sending…" : "Send reply"}</Button>
          </div>
        </form>
        </div>
        <aside className="max-h-[35dvh] shrink-0 overflow-y-auto border-t border-border bg-[#fbfbfb] px-4 py-4 md:max-h-none md:w-[320px] md:border-l md:border-t-0 dark:bg-black/10">
          {d ? <TicketOrders d={d} /> : <div className="space-y-2"><Bar className="h-4" /><Bar className="h-16" /></div>}
        </aside>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function TicketsPage() {
  return <AdminShell><TicketsList /></AdminShell>;
}
