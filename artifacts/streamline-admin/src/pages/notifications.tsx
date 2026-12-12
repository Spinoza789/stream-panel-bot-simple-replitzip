import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {field,useDesk,useSave,type Config} from "@/lib/desk";
import { useQueryClient } from "@tanstack/react-query";
import {
  useGetAdminNotifications, getGetAdminNotificationsQueryKey, usePreviewAdminNotification, useSendAdminNotification,
  useCancelAdminNotification, useRequestAdminNotificationImage, useCompleteAdminNotificationImage,
  type NotificationPreview, type NotificationCampaign, type NotificationDraftInputAudience, type NotificationRecipient, type NotificationSubscriptionFilter, type NotificationSubscriptionGroup,
} from "@workspace/api-client-react";
import { AlertTriangle, ImagePlus, Megaphone, Send, Trash2, Eye } from "lucide-react";
import { AdminShell } from "@/components/admin/shell";
import { useAdminReady } from "@/components/admin/access";
import { Bar, EmptyState, ErrorState, PageHeader, Panel, StatusBadge } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { errorMessage, formatDateTime, relativeTime, statusTone } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";
import { cn } from "@/lib/utils";
import { NotificationRecipients } from "@/components/admin/notification-recipients";

const MAX_CHARS = 20000;
const PART = 3500;
const MAX_BYTES = 8 * 1024 * 1024;
const AUDIENCES: { key: NotificationDraftInputAudience; label: string; hint: string }[] = [
  { key: "retail", label: "Customers", hint: "Retail buyers" },
  { key: "resellers", label: "Resellers", hint: "Reseller accounts" },
  { key: "all", label: "Both", hint: "Customers and resellers" },
  { key: "specific", label: "Specific users", hint: "Choose individuals" },
];
const audienceLabel = (a: string) => a === "retail" ? "Customers" : a === "resellers" ? "Resellers" : a === "all" ? "Both" : a === "specific" ? "Specific users" : a;
const audienceRecipients = (a: string) => a === "retail" ? "customers" : a === "resellers" ? "resellers" : a === "specific" ? "selected users" : "customers and resellers";
const SUBSCRIPTION_GROUPS: { key: NotificationSubscriptionGroup; label: string }[] = [
  { key: "paid", label: "Active paid subscriptions" },
  { key: "trial", label: "Active trials" },
  { key: "expired_paid", label: "Expired paid subscriptions" },
  { key: "expired_trial", label: "Expired trials" },
];
const ALL_GROUPS = SUBSCRIPTION_GROUPS.map((group) => group.key);
const subscriptionLabel = (groups?: NotificationSubscriptionGroup[], legacy?: NotificationSubscriptionFilter) => {
  if (groups?.includes("never")) return "Never purchased";
  if (groups) return groups.length === ALL_GROUPS.length ? "All four subscription groups" :
    groups.length ? SUBSCRIPTION_GROUPS.filter((group) => groups.includes(group.key)).map((group) => group.label).join(", ") : "No groups selected";
  return legacy === "paid" ? "Active paid subscriptions" : legacy === "trial" ? "Active trials" :
    legacy === "expired" ? "Expired subscriptions and trials" : "All subscription statuses";
};
const DONE = new Set(["sent", "done", "completed", "complete", "cancelled", "canceled", "failed", "finished"]);
const toMs = (t: number) => (t < 1e12 ? t * 1000 : t);

type Img = { state: "uploading"; name: string; local: string } | { state: "ready"; name: string; local: string; imageId: string; url: string };

function DeliveryList({campaign}:{campaign:string}){
 const [page,setPage]=useState(0);
 const q=useDesk<{items:{id:string;status:string;parts:number}[];more:boolean}>("deliveries",{campaign,page},true)
 return <div className="my-2 max-h-60 overflow-auto rounded-lg border p-2 text-xs">
 {q.error?.message}{q.isLoading&&"Loading…"}
 {q.data?.items.map(r=><p className="flex justify-between gap-2 border-b py-1" key={r.id+r.status}><span>{r.id}</span><span>{r.status} · {r.parts} parts</span></p>)}
 <div className="mt-2 flex justify-between"><Button size="sm" variant="outline" disabled={!page} onClick={()=>setPage(page-1)}>Previous</Button>
 <Button size="sm" variant="outline" disabled={!q.data?.more} onClick={()=>setPage(page+1)}>Next</Button></div></div>
}

function Composer() {
  const config=useDesk<Config>("config");
  const saveTemplate=useSave("template","Templates updated"),test=useSave("test","Test sent to the support administrator");
  const [name,setName]=useState(""),[schedule,setSchedule]=useState(""),[label,setLabel]=useState(""),[link,setLink]=useState(""),[delivery,setDelivery]=useState("");
  const templates=config.data?.templates??[];
  usePageMeta("Notifications", "Broadcast announcements to customers and resellers through the Telegram bot.");
  const ready = useAdminReady();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [body, setBody] = useState("");
  const [audience, setAudience] = useState<NotificationDraftInputAudience>("retail");
  const [selected, setSelected] = useState<NotificationRecipient[]>([]);
  const [subscriptionGroups, setSubscriptionGroups] = useState<NotificationSubscriptionGroup[]>(ALL_GROUPS);
  const [img, setImg] = useState<Img | null>(null);
  const [imgError, setImgError] = useState<string | null>(null);
  const [preview, setPreview] = useState<NotificationPreview | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState<NotificationCampaign | null>(null);
  const [now, setNow] = useState(Date.now());
  const gen = useRef(0);
  const revision = useRef(0);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const list = useGetAdminNotifications({
    query: {
      enabled: ready, queryKey: getGetAdminNotificationsQueryKey(),
      refetchInterval: (q) => (q.state.data?.items.some((c) => !DONE.has(c.status)) ? 5000 : 30000),
    },
  });
  const previewM = usePreviewAdminNotification();
  const sendM = useSendAdminNotification();
  const cancelM = useCancelAdminNotification();
  const requestImg = useRequestAdminNotificationImage();
  const completeImg = useCompleteAdminNotificationImage();

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const localUrl = img?.local;
  useEffect(() => () => { if (localUrl) URL.revokeObjectURL(localUrl); }, [localUrl]);

  const invalidate = () => { revision.current++; setPreview(null); setConfirming(false); previewM.reset(); };
  const changeGroups = (groups: NotificationSubscriptionGroup[]) => {
    setSubscriptionGroups(groups); setSelected([]); invalidate();
  };
  const selectAudience = (next: NotificationDraftInputAudience) => {
    if (next !== audience) { setAudience(next); setSelected([]); invalidate(); }
  };
  const telegram = list.data?.telegramEnabled !== false;
  const max = Math.min(list.data?.maxCharacters ?? MAX_CHARS, MAX_CHARS);
  const len = body.length;
  const parts = Math.max(1, Math.ceil(len / PART)) + (img ? 1 : 0);
  const uploading = img?.state === "uploading";
  const expired = preview ? toMs(preview.expiresAt) <= now : false;
  const busy = previewM.isPending || sendM.isPending || uploading;

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    setImgError(null);
    if (f.type !== "image/jpeg" && f.type !== "image/png") { setImgError("Use a JPEG or PNG image."); return; }
    if (f.size > MAX_BYTES) { setImgError("Images must be 8 MiB or smaller."); return; }
    invalidate();
    const my = ++gen.current;
    const local = URL.createObjectURL(f);
    setImg({ state: "uploading", name: f.name, local });
    try {
      const up = await requestImg.mutateAsync({ data: { size: f.size, contentType: f.type } });
      const res = await fetch(up.uploadURL, { method: "PUT", body: f, headers: { "Content-Type": f.type }, credentials: "omit" });
      if (!res.ok) throw new Error(`Upload failed (${res.status})`);
      const done = await completeImg.mutateAsync({ imageId: up.imageId, data: {} });
      if (gen.current !== my) return;
      setImg({ state: "ready", name: f.name, local, imageId: done.imageId, url: done.url });
    } catch (err) {
      if (gen.current !== my) return;
      setImg(null);
      setImgError(errorMessage(err));
    }
  };
  const removeImg = () => { gen.current++; setImg(null); setImgError(null); invalidate(); };

  const doPreview = () => {
    if (!subscriptionGroups.length || (!body.trim() && img?.state !== "ready") || busy || (audience === "specific" && !selected.length)) return;
    const requestedRevision = revision.current;
    previewM.mutate(
      { data: { body, audience, subscriptionGroups, ...(schedule?{sendAt:Math.floor(new Date(schedule).getTime()/1000)}:{}), ...(label||link?{buttonLabel:label.trim(),buttonUrl:link.trim()}:{}), ...(audience === "specific" ? { recipientIds: selected.map((u) => u.telegramId) } : {}), ...(img?.state === "ready" ? { imageId: img.imageId } : {}) } },
      { onSuccess: (p) => { if (revision.current === requestedRevision) setPreview(p); } },
    );
  };
  const sentSnapshot = useRef<string>("");
  const doSend = () => {
    if (!preview || expired || sendM.isPending || !telegram || preview.recipients < 1) return;
    const sentRevision=revision.current;
    const snap = JSON.stringify([body, audience, img?.state === "ready" ? img.imageId : null, selected.map((u) => u.telegramId), subscriptionGroups]);
    sentSnapshot.current = snap;
    sendM.mutate({ data: { previewId: preview.previewId } }, {
      onSuccess: (r) => {
        qc.setQueryData(getGetAdminNotificationsQueryKey(), (old: typeof list.data) => old ? { ...old, items: r.items } : old);
        qc.invalidateQueries({ queryKey: getGetAdminNotificationsQueryKey() });
        toast({ title: preview.sendAt?"Scheduled":"Queued for delivery", description: preview.sendAt?formatDateTime(preview.sendAt):`Campaign ${r.campaignId.slice(0, 8)} is sending. Progress updates below.` });
        setConfirming(false); setPreview(null);
        const nowSnap = JSON.stringify([bodyRef.current, audRef.current, imgRef.current?.state === "ready" ? imgRef.current.imageId : null, selectedRef.current.map((u) => u.telegramId), filterRef.current]);
        if (revision.current===sentRevision && nowSnap === sentSnapshot.current) { setSchedule("");setLabel("");setLink("");setBody(""); gen.current++; setImg(null); setSelected([]); }
      },
      onError: () => setConfirming(false),
    });
  };
  const bodyRef = useRef(body); bodyRef.current = body;
  const audRef = useRef(audience); audRef.current = audience;
  const imgRef = useRef(img); imgRef.current = img;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const filterRef = useRef(subscriptionGroups); filterRef.current = subscriptionGroups;

  const doCancel = () => {
    if (!cancelling || cancelM.isPending) return;
    cancelM.mutate({ campaignId: cancelling.id, data: {} }, {
      onSuccess: (r) => {
        qc.setQueryData(getGetAdminNotificationsQueryKey(), (old: typeof list.data) => old ? { ...old, items: r.items } : { items: r.items });
        toast({ title: "Remaining deliveries cancelled" });
        setCancelling(null);
      },
    });
  };

  const items = (list.data?.items ?? []).slice(0, 20);
  const secsLeft = preview ? Math.max(0, Math.round((toMs(preview.expiresAt) - now) / 1000)) : 0;

  return (
    <>
      <PageHeader title="Notifications" description="Write one announcement and the bot delivers it to eligible users in the chosen audience. No announcement opt-in is required. Long messages split into parts of up to 3,500 characters. Images appear before the text." />
      {list.data && !telegram && (
        <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-[#ffd79d] bg-[#fff5e0] p-3 text-sm text-[#5e4200] dark:bg-[#ffd79d]/10 dark:text-[#ffd79d]" data-testid="status-telegram-disabled">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div><div className="font-semibold">Telegram delivery is off in this environment</div>You can draft and preview, but sending is disabled until the bot is connected.</div>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Panel title="Compose">
          <div className="space-y-4">
            <div>
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">Audience</div>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#f1f1f1] p-1 dark:bg-white/5 sm:grid-cols-4" role="radiogroup">
                {AUDIENCES.map((a) => (
                  <button key={a.key} type="button" role="radio" aria-checked={audience === a.key} data-testid={`button-audience-${a.key}`}
                    onClick={() => selectAudience(a.key)}
                    className={cn("rounded-md px-2 py-1.5 text-left transition-colors", audience === a.key ? "bg-card shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                    <div className="text-[13px] font-semibold">{a.label}</div>
                    <div className="text-[11px] text-muted-foreground">{a.hint}</div>
                  </button>
                ))}
              </div>
            </div>
            <fieldset className="space-y-2" data-testid="subscription-groups">
              <legend className="mb-1.5 text-xs font-medium text-muted-foreground">Subscription groups</legend>
              <label className="flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" checked={subscriptionGroups.length === ALL_GROUPS.length}
                  ref={(element) => { if (element) element.indeterminate = !subscriptionGroups.includes("never") && subscriptionGroups.length > 0 && subscriptionGroups.length < ALL_GROUPS.length; }}
                  onChange={(e) => changeGroups(e.target.checked ? ALL_GROUPS : [])} data-testid="select-all-subscription-groups" />
                Select all groups
              </label>
              <div className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-2">
                {SUBSCRIPTION_GROUPS.map((group) => (
                  <label key={group.key} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={subscriptionGroups.includes(group.key)}
                      onChange={(e) => changeGroups(ALL_GROUPS.filter((key) => key === group.key ? e.target.checked : subscriptionGroups.includes(key)))}
                      data-testid={`subscription-group-${group.key}`} />
                    {group.label}
                  </label>
                ))}
              </div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" data-testid="subscription-group-never" checked={subscriptionGroups.includes("never")} onChange={e=>changeGroups(e.target.checked?["never"]:[])}/>Never purchased only</label>
              <p className="text-xs text-muted-foreground">Choose any combination of the four groups or target only contacts with no recorded purchases. Each person receives the announcement once. Expired groups exclude people with an active subscription or trial. Uses saved records. Reseller groups match the customer services they manage.</p>
              {!subscriptionGroups.length && <p className="text-xs text-muted-foreground">Select at least one group to preview your announcement.</p>}
            </fieldset>
            <details className="text-sm"><summary className="cursor-pointer font-medium">Schedule or add a link button {schedule&&" · "+formatDateTime(new Date(schedule).getTime()/1000)} {label&&" · "+label}</summary>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <label className="min-w-0 sm:col-span-2">Send at local time (leave blank for immediate delivery)<input className={field+" block w-full"} type="datetime-local" value={schedule} onChange={e=>{setSchedule(e.target.value);invalidate()}}/></label>
            <input className={field} aria-label="Button text" placeholder="Button text" maxLength={50} value={label} onChange={e=>{setLabel(e.target.value);invalidate()}}/>
            <input className={field} type="url" aria-label="Button URL" placeholder="https://" maxLength={500} value={link} onChange={e=>{setLink(e.target.value);invalidate()}}/></div></details>
            {audience === "specific" && subscriptionGroups.length > 0 && (
              <NotificationRecipients key={subscriptionGroups.join(",")} subscriptionGroups={subscriptionGroups} selected={selected}
                onChange={(users) => { setSelected(users); invalidate(); }} />
            )}
            <div>
              <div className="mb-3 flex flex-wrap gap-2">
                <select className={field+" flex-1"} aria-label="Load message template" value="" onChange={e=>{const t=templates.find(t=>t.name===e.target.value);if(t){setName(t.name);setBody(t.body);invalidate()}}}>
                <option value="">Load text template</option>{templates.map(t=><option key={t.name}>{t.name}</option>)}</select>
                <input className={field+" flex-1"} placeholder="Template name" aria-label="Template name" maxLength={60} value={name} onChange={e=>setName(e.target.value)}/>
                <Button variant="outline" disabled={!body.trim()||!name.trim()||saveTemplate.isPending} onClick={()=>saveTemplate.mutate({name,body})}>{templates.some(t=>t.name===name.trim())?"Update template":"Save template"}</Button>
                {templates.some(t=>t.name===name.trim())&&<Button variant="outline" disabled={saveTemplate.isPending} onClick={()=>{if(window.confirm("Delete this saved template?"))saveTemplate.mutate({name,body:""},{onSuccess:()=>setName("")})}}>Delete template</Button>}
              </div>
              <Textarea value={body} maxLength={max} rows={10} data-testid="input-notification-body"
                onChange={(e) => { setBody(e.target.value); invalidate(); }}
                placeholder="Write your announcement. Emoji and line breaks are kept exactly as typed."
                className="min-h-[220px] resize-y text-sm leading-relaxed" />
              <div className="mt-1.5 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                <span data-testid="text-parts">{len === 0 ? "Empty" : `${parts} Telegram message${parts === 1 ? "" : "s"} per person${img ? " (photo + text)" : ""}`}</span>
                <span className={cn("num", len > max * 0.95 && "text-[#b45309]")} data-testid="text-char-count">{len.toLocaleString()} / {max.toLocaleString()}</span>
              </div>
            </div>
            <div>
              <input ref={fileRef} type="file" accept="image/jpeg,image/png" className="hidden" onChange={onFile} data-testid="input-image-file" />
              {img ? (
                <div className="flex items-center gap-3 rounded-lg border border-border p-2">
                  <img src={img.local} alt="" className={cn("h-14 w-14 rounded-md object-cover", uploading && "opacity-50")} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{img.name}</div>
                    <div className="text-xs text-muted-foreground" data-testid="status-image">{uploading ? "Uploading…" : "Ready. Sent as a photo before the text."}</div>
                  </div>
                  <Button variant="ghost" size="icon" onClick={removeImg} aria-label="Remove image" data-testid="button-remove-image"><Trash2 className="h-4 w-4" /></Button>
                </div>
              ) : (
                <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={sendM.isPending} data-testid="button-add-image"><ImagePlus className="mr-1.5 h-4 w-4" /> Add image</Button>
              )}
              <p className="mt-1.5 text-[11px] text-muted-foreground">JPEG or PNG up to 8 MiB. It is stored at an unlisted public link so Telegram can fetch it.</p>
              {imgError && <p className="mt-1 text-xs text-destructive" data-testid="text-image-error">{imgError}</p>}
            </div>
            {previewM.isError && <p className="text-xs text-destructive">{errorMessage(previewM.error)}</p>}
            {sendM.isError && <p className="text-xs text-destructive" data-testid="text-send-error">{errorMessage(sendM.error)} Your draft is kept.</p>}
            <div className="flex justify-end border-t border-border pt-3">
              <Button onClick={doPreview} disabled={!ready || !subscriptionGroups.length || (!body.trim() && img?.state !== "ready") || busy || len > max || (audience === "specific" && !selected.length)} data-testid="button-preview">
                <Eye className="mr-1.5 h-4 w-4" />{previewM.isPending ? "Checking…" : uploading ? "Waiting for image…" : "Preview"}
              </Button>
            </div>
          </div>
        </Panel>

        <Panel title="Preview" aside={<span className="text-[11px] text-muted-foreground">Nothing is sent yet</span>}>
          {!preview ? (
            <p className="text-sm text-muted-foreground">Preview counts eligible recipients and how the message splits. Any edit clears it.</p>
          ) : (
            <div className="space-y-3" data-testid="panel-preview">
              <p className="text-xs font-medium" data-testid="preview-subscription-filter">{subscriptionLabel(preview.subscriptionGroups, preview.subscriptionFilter)}</p>
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-lg bg-[#f1f1f1] p-2.5 dark:bg-white/5"><div className="num text-2xl font-semibold" data-testid="text-recipients">{preview.recipients.toLocaleString()}</div><div className="text-[11px] text-muted-foreground">{audienceRecipients(preview.audience)}</div></div>
                <div className="rounded-lg bg-[#f1f1f1] p-2.5 dark:bg-white/5"><div className="num text-2xl font-semibold" data-testid="text-parts-preview">{preview.partsPerRecipient}</div><div className="text-[11px] text-muted-foreground">messages each</div></div>
              </div>
              <div className="max-h-56 overflow-y-auto rounded-xl bg-[#e7efe9] p-2.5 dark:bg-black/20">
                {img?.state === "ready" && <img src={img.url} alt="" className="mb-2 max-h-40 w-full rounded-lg object-cover" />}
                <div className="whitespace-pre-wrap break-words rounded-lg bg-card px-2.5 py-2 text-[13px] shadow-sm">{preview.body.length > 600 ? preview.body.slice(0, 600) + "…" : preview.body}</div>
              </div>
              <div className={cn("text-xs", expired ? "text-destructive" : "text-muted-foreground")}>{expired ? "Preview expired. Preview again." : `Valid for ${Math.floor(secsLeft / 60)}:${String(secsLeft % 60).padStart(2, "0")}`}</div>
              {preview.recipients < 1 && <p className="text-xs text-destructive">No eligible recipients in this audience.</p>}
              {!!preview.skippedRecipients && <p className="text-xs text-destructive">{preview.skippedRecipients} selected user(s) are no longer eligible and will not receive this message.</p>}
              {preview.audience === "specific" && <ul className="max-h-40 overflow-y-auto text-xs" aria-label="Recipient preview">
                {preview.selectedUsers?.map((user) => <li key={user.telegramId} className="break-all py-1">
                  {user.username ? "@" + user.username + " · " : ""}{user.telegramId}{!user.eligible ? " · Excluded: " + user.reason : ""}
                </li>)}
              </ul>}
              {!!preview.sendAt&&<p className="text-sm font-medium">Scheduled for {formatDateTime(preview.sendAt)}</p>}
              {preview.buttonLabel&&<p className="break-all rounded-lg border p-2 text-sm">{preview.buttonLabel} → {preview.buttonUrl}</p>}
              {config.data?.ownerTest&&telegram&&<Button variant="outline" className="w-full" disabled={expired||test.isPending||sendM.isPending} onClick={()=>test.mutate({previewId:preview.previewId})}>Send test to admin now</Button>}
              <Button className="w-full" disabled={expired || preview.recipients < 1 || !telegram || sendM.isPending} onClick={() => setConfirming(true)} data-testid="button-review-send">
                <Send className="mr-1.5 h-4 w-4" /> {preview.sendAt?"Schedule…":"Send…"}
              </Button>
            </div>
          )}
        </Panel>
      </div>

      <div className="mt-4">
        <Panel flush title={<span className="px-4">Recent broadcasts</span>} aside={<span className="pr-4 text-[11px] text-muted-foreground">Counts are message deliveries, not people</span>}>
          {list.isError ? <div className="p-4"><ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} /></div>
            : list.isLoading || !ready ? <div className="space-y-2 p-4"><Bar className="h-4" /><Bar className="h-4 w-2/3" /></div>
            : items.length === 0 ? <EmptyState icon={<Megaphone className="h-5 w-5" />} title="No broadcasts yet">Your last 20 announcements and their delivery progress appear here.</EmptyState>
            : (
              <ul className="divide-y divide-border border-t border-border">
                {items.map((c) => {
                  const total = Object.values(c.counts).reduce((a, b) => a + b, 0);
                  const active = !DONE.has(c.status);
                  return (
                    <li key={c.id} className="flex flex-col gap-2 p-4 md:flex-row md:items-start" data-testid={`row-campaign-${c.id}`}>
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <StatusBadge status={c.status} tone={statusTone(c.status)} />
                          {!!c.sendAt&&<span>Scheduled for {formatDateTime(c.sendAt)}</span>}<span>{audienceLabel(c.audience)}</span><span>·</span>
                          <span title={formatDateTime(c.createdAt)}>{relativeTime(c.createdAt)}</span>
                        </div>
                        <p className="line-clamp-2 whitespace-pre-wrap break-words text-sm">{c.body}</p><button className="mt-1 text-xs underline" onClick={()=>setDelivery(delivery===c.id?"":c.id)}>{delivery===c.id?"Hide deliveries":"View deliveries"}</button>
                        {delivery===c.id&&<DeliveryList campaign={c.id}/>}
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {Object.entries(c.counts).map(([k, v]) => (
                            <span key={k} className="rounded-md bg-[#f1f1f1] px-1.5 py-px text-[11px] dark:bg-white/10" data-testid={`text-count-${c.id}-${k}`}>{k} <span className="num font-semibold">{v}</span></span>
                          ))}
                          <span className="px-1 text-[11px] text-muted-foreground">of {total} message parts</span>
                        </div>
                      </div>
                      {active && <Button variant="outline" size="sm" onClick={() => setCancelling(c)} data-testid={`button-cancel-${c.id}`}>Cancel</Button>}
                    </li>
                  );
                })}
              </ul>
            )}
        </Panel>
      </div>

      <Dialog open={confirming && !!preview} onOpenChange={(o) => { if (!o && !sendM.isPending) setConfirming(false); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{preview?.sendAt?"Schedule for "+formatDateTime(preview.sendAt)+"?":"Send this announcement?"}</DialogTitle>
            <DialogDescription>
              {preview && <>The bot will message <b className="text-foreground">{preview.recipients.toLocaleString()}</b> {audienceRecipients(preview.audience)}. Filter: <b className="text-foreground">{subscriptionLabel(preview.subscriptionGroups, preview.subscriptionFilter)}</b>. <b className="text-foreground">{preview.partsPerRecipient}</b> message{preview.partsPerRecipient === 1 ? "" : "s"} each. Once delivered, messages cannot be recalled.</>}
            </DialogDescription>
          </DialogHeader>
          {expired && <p className="text-xs text-destructive">This preview has expired. Close and preview again.</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)} disabled={sendM.isPending}>Back</Button>
            <Button onClick={doSend} disabled={!preview || expired || sendM.isPending || !telegram || preview.recipients < 1} data-testid="button-confirm-send">{sendM.isPending ? "Queuing…" : preview?.sendAt?"Schedule":"Send now"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!cancelling} onOpenChange={(o) => { if (!o && !cancelM.isPending) { setCancelling(null); cancelM.reset(); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cancel remaining deliveries?</DialogTitle>
            <DialogDescription>Messages not yet sent will be dropped. Anything already delivered stays in people's chats and cannot be recalled.</DialogDescription>
          </DialogHeader>
          {cancelM.isError && <p className="text-xs text-destructive">{errorMessage(cancelM.error)}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelling(null)} disabled={cancelM.isPending}>Keep sending</Button>
            <Button variant="destructive" onClick={doCancel} disabled={cancelM.isPending} data-testid="button-confirm-cancel">{cancelM.isPending ? "Cancelling…" : "Cancel deliveries"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export default function NotificationsPage() {
  return <AdminShell><Composer /></AdminShell>;
}
