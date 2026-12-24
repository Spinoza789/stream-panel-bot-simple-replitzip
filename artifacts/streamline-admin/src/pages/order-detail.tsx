import { useEffect, useState } from "react";
import { Link, useParams } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetAdminOrder,
  getGetAdminOrderQueryKey,
  getListAdminOrdersQueryKey,
  getGetAdminOverviewQueryKey,
  usePreviewTrialRecovery,
  useConfirmTrialRecovery,
  useResolveAdminOrder,
  useAllowAnotherTrial,
  useConfirmOrderPayment,
  useCloseOrderOffPlatform,
  useChangeOrderPlan,
  type OrderPlanOption,
  type PaymentConfirmResult,
  type AdminOrder,
  type OrderResolveResult,
  type RecoveryDraft,
  type RecoveryResult,
} from "@workspace/api-client-react";
import { AlertTriangle, ArrowLeft, CheckCircle2, CircleCheck, Clock, Gift, FileSearch, KeyRound, LifeBuoy, Lock, MessageSquarePlus, Plus, Trash2 } from "lucide-react";
import { AccountDetails, AddSubscriptionDialog, DeleteSubscriptionDialog } from "@/components/admin/subscriptions";
import { NewTicketDialog } from "@/components/admin/create";
import { AdminShell } from "@/components/admin/shell";
import { LIVE, useAdminReady } from "@/components/admin/access";
import { Bar, CopyId, EmptyState, ErrorState, KindTag, PageHeader, Panel, StatusBadge } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { errorMessage, errorStatus, formatDateTime, relativeTime, toDate } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";

function Detail() {
  const params = useParams<{ id: string }>();
  const id = decodeURIComponent(params.id ?? "");
  usePageMeta(`Order ${id.slice(0, 10)}`, "Order status explanation and trial recovery for a single UKCTV order.");
  const ready = useAdminReady();
  const q = useGetAdminOrder(id, { query: { enabled: ready && !!id, queryKey: getGetAdminOrderQueryKey(id), ...LIVE } });
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<RecoveryResult | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [messaging, setMessaging] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [resolved, setResolved] = useState<OrderResolveResult | null>(null);
  const [granting, setGranting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [closing, setClosing] = useState(false);
  const [paymentNote, setPaymentNote] = useState("");
  const [grantNote, setGrantNote] = useState("");

  const back = (
    <Link href="/orders" className="inline-flex items-center gap-1 hover:text-foreground" data-testid="link-back">
      <ArrowLeft className="h-3.5 w-3.5" /> Orders
    </Link>
  );

  if (q.isError) {
    const notFound = errorStatus(q.error) === 404;
    return (
      <>
        <PageHeader title={notFound ? "Order not found" : "Order"} eyebrow={back} />
        {notFound ? (
          <Panel><EmptyState icon={<FileSearch className="h-5 w-5" />} title="No order with this ID">Check the ID. It may have been copied with extra characters: <span className="font-mono">{id}</span></EmptyState></Panel>
        ) : (
          <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} />
        )}
      </>
    );
  }

  const d = q.data;
  return (
    <>
      <PageHeader
        eyebrow={back}
        title={d ? `Order ${d.order.id.length > 16 ? d.order.id.slice(0, 8) + "…" : d.order.id}` : "Loading order"}
        description={d ? <span className="inline-flex flex-wrap items-center gap-2"><StatusBadge status={d.order.status} /><KindTag kind={d.order.kind} /><span>{formatDateTime(d.order.createdAt)}</span></span> : undefined}
        actions={d ? (
          <>
            {/^[1-9][0-9]*$/.test(d.order.customer) && <Button variant="outline" onClick={() => setMessaging(true)} data-testid="button-message-customer"><MessageSquarePlus className="mr-1.5 h-4 w-4" /> New ticket</Button>}
            {/^[1-9][0-9]*$/.test(d.order.customer) && <Button variant="outline" onClick={() => setAdding(true)} data-testid="button-add-for-customer"><Plus className="mr-1.5 h-4 w-4" /> Add subscription</Button>}
            {d.canDelete && <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => setDeleting(true)} data-testid="button-delete-order-subscription"><Trash2 className="mr-1.5 h-4 w-4" /> Delete</Button>}
            {d.trialGrant === "available" && <Button variant="outline" onClick={() => setGranting(true)} data-testid="button-allow-trial"><Gift className="mr-1.5 h-4 w-4" /> Try another trial</Button>}
            {d.trialGrant === "granted" && <Button variant="outline" disabled data-testid="button-trial-allowed"><Gift className="mr-1.5 h-4 w-4" /> Another trial allowed</Button>}
            {d.canConfirmPayment && <Button onClick={() => setConfirming(true)} data-testid="button-confirm-payment"><CircleCheck className="mr-1.5 h-4 w-4" /> Confirm payment</Button>}
            {d.canClose && <Button variant="outline" onClick={() => setClosing(true)} data-testid="button-sorted-off-platform"><CheckCircle2 className="mr-1.5 h-4 w-4" /> Sorted off platform</Button>}
            {d.canResolve && <Button onClick={() => setResolving(true)} data-testid="button-go-ahead"><CircleCheck className="mr-1.5 h-4 w-4" /> Go ahead</Button>}
            {d.recoveryEligible && <Button onClick={() => setOpen(true)} data-testid="button-start-recovery"><LifeBuoy className="mr-1.5 h-4 w-4" /> Recover trial</Button>}
          </>
        ) : undefined}
      />

      {result && (
        <div className="rise mb-5 flex gap-3 rounded-xl border border-[#b3d2f5] bg-[#eaf4ff] p-4 text-sm" data-testid="status-recovery-result">
          <Clock className="mt-0.5 h-4 w-4 shrink-0 text-[#00527c]" />
          <div>
            <p className="font-semibold text-[#00527c]">{result.queued ? "Order re-queued for processing" : "Recovery not queued"}</p>
            <p className="mt-0.5 text-[#303030]">{result.message}</p>
            {result.queued && <p className="mt-1 text-xs text-muted-foreground">This does not mean the trial was delivered. Watch this order's status; it updates every 30 seconds.</p>}
          </div>
        </div>
      )}

      {(grantNote || d?.trialGrant === "granted") && (
        <div className="rise mb-5 flex gap-3 rounded-xl border border-[#b3d2f5] bg-[#eaf4ff] p-4 text-sm" data-testid="status-trial-grant">
          <Gift className="mt-0.5 h-4 w-4 shrink-0 text-[#00527c]" />
          <div>
            <p className="font-semibold text-[#00527c]">Another free trial is allowed</p>
            <p className="mt-0.5 text-[#303030]">{grantNote || d?.trialGrantReason}</p>
          </div>
        </div>
      )}

      {d && d.order.txidSharedWith.length > 0 && (
        <div className="rise mb-5 flex gap-3 rounded-xl border border-[#e8b86b] bg-[#fff5e4] p-4 text-sm text-[#5e4200]" data-testid="status-duplicate-txid">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-semibold">Duplicate transaction ID</p>
            <p className="mt-0.5">The same TXID is also on {d.order.txidSharedWith.length === 1 ? "another order" : "other orders"}:{" "}
              {d.order.txidSharedWith.map((oid, i) => (
                <span key={oid}>{i > 0 && ", "}<Link href={`/orders/${oid}`} className="font-mono font-medium underline">{oid.slice(0, 8)}…</Link></span>
              ))}. One payment can only pay for one order, so check them before confirming anything by hand.</p>
          </div>
        </div>
      )}

      {paymentNote && (
        <div className="rise mb-5 flex gap-3 rounded-xl border border-[#b3d2f5] bg-[#eaf4ff] p-4 text-sm" data-testid="status-payment-confirmed">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#00527c]" />
          <div>
            <p className="font-semibold text-[#00527c]">Payment confirmed</p>
            <p className="mt-0.5 text-[#303030]">{paymentNote}</p>
          </div>
        </div>
      )}

      {resolved && (
        <div className="rise mb-5 flex gap-3 rounded-xl border border-[#b3d2f5] bg-[#eaf4ff] p-4 text-sm" data-testid="status-resolve-result">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#00527c]" />
          <div>
            <p className="font-semibold text-[#00527c]">{resolved.outcome === "closed" ? "Taken out of review" : resolved.outcome === "fulfilled" ? "Order delivered" : "Order queued for delivery"}</p>
            <p className="mt-0.5 text-[#303030]">{resolved.message}</p>
            {resolved.outcome === "queued" && <p className="mt-1 text-xs text-muted-foreground">Watch this order's status; it updates every 30 seconds. If it comes back to review, the reason is shown above.</p>}
          </div>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
        <div className="space-y-5">
          <Panel title="Account details" aside={d && d.removedAt > 0 ? <span className="text-xs text-muted-foreground">Deleted {formatDateTime(d.removedAt)}</span> : undefined}>
            {q.isLoading || !d ? (
              <div className="space-y-2"><Bar className="h-4 w-full" /><Bar className="h-4 w-2/3" /></div>
            ) : d.account ? (
              <AccountDetails username={d.account.username} password={d.account.password} serverUrl={d.account.serverUrl} expiresAt={d.account.expiresAt} connections={d.connections} copyAll />
            ) : (
              <div className="flex gap-3 text-sm">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <div>
                  <p className="font-medium">No login yet</p>
                  <p className="text-muted-foreground">{d.order.status === "fulfilled" ? "This order did not create an account of its own (credit packs and renewals extend an existing one)." : "The username and password appear here once the account has been created."}</p>
                </div>
              </div>
            )}
          </Panel>
          <Panel title="What's happening">
            {q.isLoading || !d ? (
              <div className="space-y-2"><Bar className="h-3.5 w-full" /><Bar className="h-3.5 w-4/5" /></div>
            ) : (
              <p className="text-[15px] leading-relaxed" data-testid="text-order-message">{d.message || "No explanation available for this status."}</p>
            )}
          </Panel>
          {d && (
            <Panel title="Order flow">
              <ol className="space-y-4" data-testid="list-order-flow">
                {d.flow.steps.map((s, i) => (
                  <li key={s.key} className="flex gap-3 text-sm">
                    <div className="flex flex-col items-center">
                      {s.state === "done" ? <CheckCircle2 className="h-5 w-5 shrink-0 text-primary" /> : s.state === "problem" ? <AlertTriangle className="h-5 w-5 shrink-0 text-[#b26a00]" /> : s.state === "current" ? <Clock className="h-5 w-5 shrink-0 text-primary" /> : <span className="m-0.5 h-4 w-4 shrink-0 rounded-full border-2 border-muted-foreground/40" />}
                      {i < d.flow.steps.length - 1 && <span className="mt-1 w-px flex-1 bg-border" />}
                    </div>
                    <div className="min-w-0 pb-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className={s.state === "waiting" ? "font-medium text-muted-foreground" : "font-medium"}>{s.label}</span>
                        {s.at > 0 && <span className="text-xs text-muted-foreground">{formatDateTime(s.at)}</span>}
                      </div>
                      {s.txid && (
                        <div className="flex flex-wrap items-center gap-x-2">
                          <CopyId value={s.txid} label="TXID" short />
                          {EXPLORERS[d.order.network] && /^[A-Za-z0-9]+$/.test(s.txid) && <a href={EXPLORERS[d.order.network] + s.txid} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-primary hover:underline">View on explorer</a>}
                        </div>
                      )}
                      {s.detail && <p className="whitespace-pre-line text-muted-foreground">{s.detail}</p>}
                    </div>
                  </li>
                ))}
              </ol>
              {d.flow.events.length > 0 && (
                <details className="mt-4 border-t pt-3 text-sm">
                  <summary className="cursor-pointer font-medium">Full history ({d.flow.events.length})</summary>
                  <ul className="mt-3 space-y-2" data-testid="list-order-events">
                    {d.flow.events.map((e, i) => (
                      <li key={i} className="grid gap-x-3 sm:grid-cols-[9.5rem_1fr]">
                        <span className="text-xs text-muted-foreground sm:pt-0.5">{formatDateTime(e.at)}</span>
                        <span className="min-w-0">{e.text}{e.txid && <span className="ml-2 inline-block align-middle"><CopyId value={e.txid} label="TXID" short /></span>}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </Panel>
          )}
          {d && d.planOptions.length > 0 && <PlanPanel order={d.order} options={d.planOptions} />}
          {d && d.failedTxids.length > 0 && (
            <Panel title="Rejected transaction IDs">
              <ul className="space-y-3 text-sm" data-testid="list-failed-txids">
                {d.failedTxids.map((f) => (
                  <li key={f.txid} className="flex gap-3">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#b26a00]" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <CopyId value={f.txid} label="TXID" short />
                        <span className="text-xs text-muted-foreground">{formatDateTime(f.at)}</span>
                        {EXPLORERS[d.order.network] && /^[A-Za-z0-9]+$/.test(f.txid) && <a href={EXPLORERS[d.order.network] + f.txid} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-primary hover:underline">View on explorer</a>}
                      </div>
                      <p className="text-muted-foreground">{f.reason}</p>
                      {f.usedBy.length > 0 && <p className="text-xs text-[#5e4200]">Now on {f.usedBy.map((oid, i) => (
                        <span key={oid}>{i > 0 && ", "}<Link href={`/orders/${oid}`} className="font-mono font-medium underline">{oid.slice(0, 8)}…</Link></span>
                      ))}</p>}
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
          {d && d.order.kind !== "trial" && d.order.status === "review" && (
            <Panel title="Finish this order">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex gap-3 text-sm">
                  {d.canResolve ? <CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" /> : <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />}
                  <div>
                    <p className="font-medium">{d.canResolve ? "Ready for your go-ahead" : "Go-ahead not available"}</p>
                    <p className="text-muted-foreground" data-testid="text-resolve-reason">{d.canResolve ? "The panel is checked first: if the customer already has what they paid for, the order is marked delivered; if not, it is delivered once." : d.resolveReason}</p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  {d.canClose && <Button variant="outline" onClick={() => setClosing(true)} data-testid="button-sorted-off-platform-inline">Sorted off platform</Button>}
                  {d.canResolve && <Button onClick={() => setResolving(true)} data-testid="button-go-ahead-inline">Go ahead</Button>}
                </div>
              </div>
            </Panel>
          )}
          {(!d || d.order.kind === "trial") && <Panel title="Trial recovery">
            {q.isLoading || !d ? (
              <Bar className="h-10 w-full" />
            ) : d.recoveryEligible ? (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex gap-3 text-sm">
                  <LifeBuoy className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <div>
                    <p className="font-medium">Eligible for recovery</p>
                    <p className="text-muted-foreground" data-testid="text-recovery-reason">{d.recoveryReason}</p>
                  </div>
                </div>
                <Button variant="outline" onClick={() => setOpen(true)} data-testid="button-start-recovery-inline">Review recovery</Button>
              </div>
            ) : (
              <div className="flex gap-3 text-sm">
                <Lock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <div>
                  <p className="font-medium">Not available for this order</p>
                  <p className="text-muted-foreground" data-testid="text-recovery-reason">{d.recoveryReason || "Recovery only applies to trials stuck before account creation."}</p>
                </div>
              </div>
            )}
          </Panel>}
        </div>
        <Panel title="Details" flush>
          {d ? <Facts o={d.order} connections={d.connections} /> : <div className="space-y-3 p-4">{Array.from({ length: 6 }).map((_, i) => <Bar key={i} className="h-4" />)}</div>}
        </Panel>
      </div>

      {d && (
        <>
          <DeleteSubscriptionDialog
            target={deleting && d.account ? { source: "retail", id: d.order.id, kind: d.order.kind, label: d.account.username } : null}
            onClose={() => setDeleting(false)}
          />
          <AddSubscriptionDialog open={adding} onClose={() => setAdding(false)} telegramId={/^[1-9][0-9]*$/.test(d.order.customer) ? d.order.customer : undefined} />
          <NewTicketDialog open={messaging} onClose={() => setMessaging(false)} telegramId={/^[1-9][0-9]*$/.test(d.order.customer) ? d.order.customer : undefined} recipient={d.order.username ? "@" + d.order.username : undefined} />
        </>
      )}
      {d && <AllowTrialDialog open={granting} onOpenChange={setGranting} orderId={d.order.id} customer={d.order.customer} label={d.order.username ? "@" + d.order.username : d.order.customer} onDone={setGrantNote} />}
      {d && <ConfirmPaymentDialog open={confirming} onOpenChange={setConfirming} order={d.order} onDone={setPaymentNote} />}
      {d && <CloseDialog open={closing} onOpenChange={setClosing} orderId={d.order.id} onDone={setResolved} />}
      {d && <ResolveDialog open={resolving} onOpenChange={setResolving} orderId={d.order.id} onDone={setResolved} />}
      {d && (
        <RecoveryDialog
          open={open}
          onOpenChange={setOpen}
          orderId={d.order.id}
          onDone={(r) => setResult(r)}
        />
      )}
    </>
  );
}

const EXPLORERS: Record<string, string> = {
  ethereum: "https://etherscan.io/tx/",
  solana: "https://solscan.io/tx/",
  bitcoin: "https://mempool.space/tx/",
};

/** The payment's transaction ID: copyable, with a link to the public block explorer for its network. */
function Txid({ o }: { o: AdminOrder }) {
  const explorer = EXPLORERS[o.network];
  // A paid order only reaches review after its payment was verified on-chain.
  const verified = ["paid", "provisioning", "fulfilled"].includes(o.status) || (o.status === "review" && o.kind !== "trial");
  return (
    <span className="inline-flex flex-col items-end gap-0.5">
      <CopyId value={o.txid} label="TXID" short />
      <span className="text-xs text-muted-foreground">
        {verified ? "Verified on-chain" : "Submitted, not verified yet"}
        {explorer && /^[A-Za-z0-9]+$/.test(o.txid) && <> · <a href={explorer + o.txid} target="_blank" rel="noopener noreferrer" className="font-medium text-primary hover:underline" data-testid="link-txid-explorer">View on explorer</a></>}
      </span>
    </span>
  );
}

function Facts({ o, connections = 0 }: { o: AdminOrder; connections?: number }) {
  const rows: [string, React.ReactNode][] = [
    ["Order ID", <CopyId value={o.id} label="Order ID" />],
    ["Customer", o.customer ? <CopyId value={o.customer} label="Customer" /> : "—"],
    ["Telegram username", o.username ? <CopyId value={"@" + o.username} label="Username" /> : <span className="text-muted-foreground">{/^[1-9][0-9]*$/.test(o.customer) ? "No username set" : "—"}</span>],
    ["Plan", o.plan || "—"],
    ...(connections > 0 ? [["Connections", <span className="num">{connections}</span>] as [string, React.ReactNode]] : []),
    ["Kind", <KindTag kind={o.kind} />],
    ["Amount", <span className="font-mono">{o.amount} <span className="font-sans font-medium">{o.symbol}</span></span>],
    ["Network", o.network || "—"],
    ["TXID", o.txid ? <Txid o={o} /> : <span className="text-muted-foreground">{o.network && o.network !== "none" ? "None submitted" : "No payment"}</span>],
    ["Created", <span><span className="num">{formatDateTime(o.createdAt)}</span><span className="block text-xs text-muted-foreground">{relativeTime(o.createdAt)}</span></span>],
  ];
  return (
    <dl className="divide-y divide-border text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-start justify-between gap-4 px-4 py-2.5">
          <dt className="shrink-0 text-muted-foreground">{k}</dt>
          <dd className="min-w-0 text-right" data-testid={`text-detail-${k.toLowerCase().replace(/\s/g, "-")}`}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Lets a customer who has used their free trial start one more from the bot. */
function AllowTrialDialog({ open, onOpenChange, orderId, customer, label, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; orderId: string; customer: string; label: string; onDone: (message: string) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const allow = useAllowAnotherTrial();
  const reset = allow.reset;

  useEffect(() => { if (open) reset(); }, [open, reset]);

  const submit = () => {
    allow.mutate(
      { telegramId: customer, data: {} },
      {
        onSuccess: (r) => {
          onDone(r.message);
          toast({ title: "Another trial allowed", description: r.message });
          onOpenChange(false);
        },
        onSettled: () => qc.invalidateQueries({ queryKey: getGetAdminOrderQueryKey(orderId) }),
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!allow.isPending) onOpenChange(o); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Let {label} try another trial</DialogTitle>
          <DialogDescription>This customer has already used their free 24-hour trial.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">They get a <b>Start another free trial</b> button in the Telegram bot. Nothing is created until they tap it; then a new trial account is made on the panel and the login is sent to them. The permission is used once, and their earlier trial stays in their history.</p>
          {allow.isError && <ErrorState title="Not allowed" message={errorMessage(allow.error)} />}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={allow.isPending} data-testid="button-cancel-allow-trial">Cancel</Button>
          <Button onClick={submit} disabled={allow.isPending} data-testid="button-confirm-allow-trial">
            {allow.isPending ? "Allowing…" : <><Gift className="mr-1.5 h-4 w-4" /> Allow another trial</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Owner confirms a payment the bot refused (late, or made against an older quote). The chain is still checked. */
function PlanPanel({ order, options }: { order: AdminOrder; options: OrderPlanOption[] }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const change = useChangeOrderPlan();
  const current = options.find((o) => o.current);
  const [planId, setPlanId] = useState(current?.planId ?? "");
  useEffect(() => { setPlanId(current?.planId ?? ""); }, [current?.planId, order.id]);
  const chosen = options.find((o) => o.planId === planId);

  const save = () => {
    if (!chosen || chosen.current) return;
    change.mutate(
      { id: order.id, data: { planId } },
      {
        onSuccess: (r) => toast({ title: "Plan changed", description: r.message }),
        onSettled: () => {
          qc.invalidateQueries({ queryKey: getGetAdminOrderQueryKey(order.id) });
          qc.invalidateQueries({ queryKey: getListAdminOrdersQueryKey() });
        },
      },
    );
  };

  return (
    <Panel title="Subscription and connections">
      <div className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          {current ? <>This order is for <span className="font-medium text-foreground">{current.label}</span>.</> : <>This order is for {order.plan}.</>} If the customer paid for something else, change it here before confirming the payment. The amount is re-priced at the rate the order was quoted at.
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <select value={planId} onChange={(e) => { setPlanId(e.target.value); change.reset(); }} disabled={change.isPending} aria-label="Plan"
            className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" data-testid="select-order-plan">
            {!current && <option value="">Choose a plan…</option>}
            {options.map((o) => (
              <option key={o.planId} value={o.planId}>{o.label} · {o.amount} {order.symbol}{o.current ? " (current)" : ""}</option>
            ))}
          </select>
          <Button onClick={save} disabled={!chosen || chosen.current || change.isPending} data-testid="button-change-plan">
            {change.isPending ? "Changing…" : "Change plan"}
          </Button>
        </div>
        {chosen && !chosen.current && <p className="text-xs text-muted-foreground">The order will ask for <span className="font-mono">{chosen.amount}</span> {order.symbol} instead of <span className="font-mono">{order.amount}</span>. Nothing is delivered until the payment is confirmed.</p>}
        {change.isError && <ErrorState title="Not changed" message={errorMessage(change.error)} />}
      </div>
    </Panel>
  );
}

function ConfirmPaymentDialog({ open, onOpenChange, order, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; order: AdminOrder; onDone: (message: string) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const confirm = useConfirmOrderPayment();
  const [txid, setTxid] = useState("");
  const [short, setShort] = useState<PaymentConfirmResult | null>(null);
  const reset = confirm.reset;
  const clean = txid.trim();
  const valid = clean.length >= 3 && clean.length <= 300;

  useEffect(() => { if (open) { setTxid(""); setShort(null); reset(); } }, [open, reset]);

  const submit = () => {
    if (!valid) return;
    confirm.mutate(
      { id: order.id, data: short ? { txid: clean, acceptUnits: short.receivedUnits } : { txid: clean } },
      {
        onSuccess: (r) => {
          if (r.outcome === "confirm") { setShort(r); return; }
          onDone(r.message);
          toast({ title: "Payment confirmed", description: r.message });
          onOpenChange(false);
        },
        onSettled: () => {
          qc.invalidateQueries({ queryKey: getGetAdminOrderQueryKey(order.id) });
          qc.invalidateQueries({ queryKey: getListAdminOrdersQueryKey() });
          qc.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!confirm.isPending) onOpenChange(o); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Confirm payment</DialogTitle>
          <DialogDescription>{order.plan} · <span className="font-mono">{order.amount}</span> {order.symbol} on {order.network}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">Paste the transaction ID (or explorer link) the customer paid with. It is checked on the blockchain and you are shown what was found before anything is confirmed. You can still confirm a different coin or an unverified payment. A transaction that already paid for another order is refused.</p>
          <textarea value={txid} onChange={(e) => { setTxid(e.target.value); setShort(null); }} rows={2} spellCheck={false} placeholder="Transaction ID"
            aria-label="Transaction ID" disabled={confirm.isPending}
            className="w-full resize-none rounded-md border border-input bg-background px-3 py-2 font-mono text-xs break-all outline-none focus-visible:ring-2 focus-visible:ring-ring" data-testid="input-confirm-txid" />
          {short && short.verdict === "match" && (
            <div className="rounded-lg border bg-muted/40 p-3" data-testid="text-payment-match">
              <div className="mb-1 flex items-center gap-2 font-semibold"><CheckCircle2 className="h-4 w-4 text-primary" /> Received {short.received}</div>
              <p className="text-muted-foreground">{short.message}</p>
            </div>
          )}
          {short && short.verdict !== "match" && (
            <div className="rounded-lg border border-[#e8b86b] bg-[#fff5e4] p-3 text-[#5e4200]" data-testid="text-payment-short">
              <div className="mb-1 flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> {short.verdict === "unverified" ? "Not verified" : `Received ${short.received}: ${short.verdict === "short" ? "less than the order asks" : short.verdict === "over" ? "more than the order asks" : "different coin"}`}</div>
              <p>{short.message}</p>
            </div>
          )}
          {confirm.isError && <ErrorState title="Not confirmed" message={errorMessage(confirm.error)} />}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={confirm.isPending} data-testid="button-cancel-confirm-payment">Cancel</Button>
          <Button onClick={submit} disabled={!valid || confirm.isPending} data-testid="button-submit-confirm-payment">
            {confirm.isPending ? "Checking the blockchain…" : short ? (short.verdict === "short" ? "Accept the smaller amount" : short.verdict === "unverified" ? "Confirm anyway" : "Confirm payment") : <><FileSearch className="mr-1.5 h-4 w-4" /> Check payment</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Takes a paid order out of review without doing anything: the owner dealt with it outside the platform. */
function CloseDialog({ open, onOpenChange, orderId, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; orderId: string; onDone: (r: OrderResolveResult) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const close = useCloseOrderOffPlatform();
  const reset = close.reset;

  useEffect(() => { if (open) reset(); }, [open, reset]);

  const submit = () => {
    close.mutate(
      { id: orderId, data: {} },
      {
        onSuccess: (r) => {
          onDone(r);
          toast({ title: "Taken out of review", description: r.message });
          onOpenChange(false);
        },
        onSettled: () => {
          qc.invalidateQueries({ queryKey: getGetAdminOrderQueryKey(orderId) });
          qc.invalidateQueries({ queryKey: getListAdminOrdersQueryKey() });
          qc.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!close.isPending) onOpenChange(o); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Sorted out off platform</DialogTitle>
          <DialogDescription>Order <span className="font-mono">{orderId}</span></DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">Use this when you have already dealt with the customer yourself. The order leaves review and is kept as completed. <b>Nothing is created or extended on the panel, and the customer is not messaged.</b> This cannot be undone from the dashboard.</p>
          {close.isError && <ErrorState title="Nothing was changed" message={errorMessage(close.error)} />}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={close.isPending} data-testid="button-cancel-sorted">Cancel</Button>
          <Button onClick={submit} disabled={close.isPending} data-testid="button-confirm-sorted">{close.isPending ? "Saving…" : "Take out of review"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Go-ahead for a paid order in review. The server reads the panel before it changes anything. */
function ResolveDialog({ open, onOpenChange, orderId, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; orderId: string; onDone: (r: OrderResolveResult) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const resolve = useResolveAdminOrder();
  const [found, setFound] = useState<OrderResolveResult | null>(null);
  const reset = resolve.reset;

  useEffect(() => {
    if (open) { setFound(null); reset(); }
  }, [open, reset]);

  const submit = () => {
    resolve.mutate(
      { id: orderId, data: found?.panelId ? { attachPanelId: found.panelId } : {} },
      {
        onSuccess: (r) => {
          if (r.outcome === "confirm") { setFound(r); return; }
          onDone(r);
          toast({ title: r.outcome === "fulfilled" ? "Order delivered" : "Order queued", description: r.message });
          onOpenChange(false);
        },
        onSettled: () => {
          qc.invalidateQueries({ queryKey: getGetAdminOrderQueryKey(orderId) });
          qc.invalidateQueries({ queryKey: getListAdminOrdersQueryKey() });
          qc.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!resolve.isPending) onOpenChange(o); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Go ahead with this order</DialogTitle>
          <DialogDescription>Order <span className="font-mono">{orderId}</span>. The payment is already verified.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {found ? (
            <div className="rounded-lg border border-[#e8b86b] bg-[#fff5e4] p-3 text-[#5e4200]" data-testid="text-resolve-confirm">
              <div className="mb-1 flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> One line found on the panel</div>
              <p>{found.message}</p>
            </div>
          ) : (
            <p className="text-muted-foreground">The panel is read first. If the upgrade or account is already there, the order is marked delivered. If it is not, the order is queued and delivered once. The customer is told in Telegram either way. This can take up to a minute.</p>
          )}
          {resolve.isError && <ErrorState title="Nothing was changed" message={errorMessage(resolve.error)} />}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={resolve.isPending} data-testid="button-cancel-go-ahead">Cancel</Button>
          <Button onClick={submit} disabled={resolve.isPending} data-testid="button-confirm-go-ahead">
            {resolve.isPending ? "Checking the panel…" : found ? "Attach this line" : <><CircleCheck className="mr-1.5 h-4 w-4" /> Check panel and go ahead</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function useCountdown(expiresAt?: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [expiresAt]);
  if (!expiresAt) return { left: 0, label: "" };
  const left = Math.max(0, Math.floor((toDate(expiresAt).getTime() - now) / 1000));
  return { left, label: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` };
}

function RecoveryDialog({ open, onOpenChange, orderId, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; orderId: string; onDone: (r: RecoveryResult) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const preview = usePreviewTrialRecovery();
  const confirm = useConfirmTrialRecovery();
  const [draft, setDraft] = useState<RecoveryDraft | null>(null);
  const [attest, setAttest] = useState(false);
  const { left, label } = useCountdown(draft?.expiresAt);
  const expired = !!draft && left === 0;
  const previewMutate = preview.mutate;

  useEffect(() => {
    if (open) {
      setDraft(null);
      setAttest(false);
      previewMutate({ id: orderId, data: {} }, { onSuccess: (r) => setDraft(r) });
    }
  }, [open, orderId, previewMutate]);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: getGetAdminOrderQueryKey(orderId) });
    qc.invalidateQueries({ queryKey: getListAdminOrdersQueryKey() });
    qc.invalidateQueries({ queryKey: getGetAdminOverviewQueryKey() });
  };

  const cancel = () => {
    if (draft && !expired && !confirm.isPending) {
      confirm.mutate({ data: { nonce: draft.nonce, attestation: false, cancel: true } }, { onSettled: refresh });
    }
    onOpenChange(false);
  };

  const submit = () => {
    if (!draft || !attest) return;
    confirm.mutate(
      { data: { nonce: draft.nonce, attestation: true, cancel: false } },
      {
        onSuccess: (r) => {
          onDone(r);
          toast({ title: r.queued ? "Order re-queued" : "Not queued", description: r.message });
          onOpenChange(false);
        },
        onSettled: refresh,
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(o) : cancel())}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Recover stuck trial</DialogTitle>
          <DialogDescription>Re-queues this same order, <span className="font-mono">{orderId}</span>, for processing. No new order is created.</DialogDescription>
        </DialogHeader>

        {preview.isPending && <div className="space-y-2 py-2"><Bar className="h-16 w-full" /><Bar className="h-4 w-2/3" /></div>}
        {preview.isError && <ErrorState title="Couldn't prepare recovery" message={errorMessage(preview.error)} onRetry={() => previewMutate({ id: orderId, data: {} }, { onSuccess: (r) => setDraft(r) })} />}

        {draft && (
          <div className="space-y-4">
            <div className="rounded-lg border border-[#e8b86b] bg-[#fff5e4] p-3 text-sm text-[#5e4200]" data-testid="text-recovery-warning">
              <div className="mb-1 flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> Check before you continue</div>
              <p>Verify in the server logs that account creation <b>never started</b> for this order. Empty (NULL) credentials on the order are <b>not proof on their own</b>: a creation that started and failed midway can leave them empty too, and re-queuing would create a duplicate account.</p>
              {draft.warning && <p className="mt-2 border-t border-[#e8b86b] pt-2">{draft.warning}</p>}
            </div>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm transition-colors hover:bg-muted/40">
              <Checkbox checked={attest} onCheckedChange={(v) => setAttest(v === true)} disabled={expired} className="mt-0.5" data-testid="checkbox-attestation" />
              <span>I checked the logs and confirmed account creation never started for this order.</span>
            </label>
            <div className={`flex items-center gap-2 text-xs ${expired ? "text-destructive" : "text-muted-foreground"}`} data-testid="text-recovery-ttl">
              <Clock className="h-3.5 w-3.5" />
              {expired ? "This confirmation expired. Close and start again." : <>Confirmation expires in <span className="num font-mono font-medium text-foreground">{label}</span> ({formatDateTime(draft.expiresAt)})</>}
            </div>
            {confirm.isError && <ErrorState title="Recovery failed" message={errorMessage(confirm.error)} />}
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={cancel} data-testid="button-cancel-recovery">Cancel</Button>
          <Button onClick={submit} disabled={!draft || !attest || expired || confirm.isPending} data-testid="button-confirm-recovery">
            {confirm.isPending ? "Queuing…" : <><CheckCircle2 className="mr-1.5 h-4 w-4" /> Re-queue this order</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function OrderDetailPage() {
  return <AdminShell><Detail /></AdminShell>;
}
