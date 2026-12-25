import { useRef, useState, type ChangeEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Pencil, Smartphone, Trash2, Upload } from "lucide-react";
import { AdminShell } from "@/components/admin/shell";
import { useAdminReady } from "@/components/admin/access";
import { Bar, CopyId, EmptyState, ErrorState, PageHeader, Panel, StatusBadge } from "@/components/admin/bits";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { errorMessage, formatDateTime, relativeTime } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";

type Release = { versionCode: number; versionName: string; notes: string; size: number; at: number };
type Listing = { releases: Release[]; download: string; byHand: boolean };
type Checked = { versionCode: number; versionName: string; size: number; problem: string | null; replaces: Release | null; published: boolean; releases: Release[] };
type Chosen = { name: string; state: "sending"; sent: number } | { name: string; state: "reading" } | { name: string; state: "read"; uploadId: string; found: Checked };

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_NOTES = 400;
const KEY = ["tv-app"];
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const named = (r: { versionName: string; versionCode: number }) => r.versionName || `build ${r.versionCode}`;

async function ask<T>(path: string, body?: unknown): Promise<T> {
  const answer = await fetch(`/api/admin/tv-app${path}`, {
    method: body === undefined ? "GET" : "POST", credentials: "include",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const said = await answer.json().catch(() => null) as (T & { error?: string }) | null;
  if (!answer.ok || !said) throw new Error(said?.error || "The server did not answer. Try again.");
  return said;
}

// The file goes straight to storage, with progress, as it can be many megabytes.
function send(url: string, file: File, progress: (sent: number) => void) {
  return new Promise<void>((done, failed) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    request.setRequestHeader("Content-Type", "application/vnd.android.package-archive");
    request.upload.onprogress = (e) => progress(e.loaded);
    request.onload = () => (request.status >= 200 && request.status < 300 ? done() : failed(new Error(`The upload was refused (${request.status}). Try again.`)));
    request.onerror = () => failed(new Error("The upload was cut off. Check your connection and try again."));
    request.send(file);
  });
}

function TvApp() {
  usePageMeta("TV app", "Publish new versions of the TV app and see the log of every version.");
  const ready = useAdminReady();
  const qc = useQueryClient();
  const { toast } = useToast();
  const list = useQuery({ queryKey: KEY, queryFn: () => ask<Listing>(""), enabled: ready });
  const picker = useRef<HTMLInputElement>(null);
  const turn = useRef(0);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Release | null>(null);
  const [edited, setEdited] = useState("");
  const [leaving, setLeaving] = useState<Release | null>(null);

  const took = (releases: Release[]) => qc.setQueryData<Listing>(KEY, (had) => (had ? { ...had, releases, byHand: false } : had));
  const clear = () => { turn.current++; setChosen(null); setProblem(null); setNotes(""); };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setProblem(null);
    if (!file.name.toLowerCase().endsWith(".apk")) { setProblem("Choose the app file. Its name ends in .apk."); return; }
    if (file.size > MAX_BYTES) { setProblem("The app file must be 100 MB or smaller."); return; }
    const mine = ++turn.current;
    setChosen({ name: file.name, state: "sending", sent: 0 });
    try {
      const up = await ask<{ uploadId: string; uploadURL: string }>("/upload", { size: file.size });
      await send(up.uploadURL, file, (sent) => { if (turn.current === mine) setChosen({ name: file.name, state: "sending", sent: Math.round((sent / file.size) * 100) }); });
      if (turn.current !== mine) return;
      setChosen({ name: file.name, state: "reading" });
      const found = await ask<Checked>("/check", { uploadId: up.uploadId });
      if (turn.current !== mine) return;
      setChosen({ name: file.name, state: "read", uploadId: up.uploadId, found });
    } catch (err) {
      if (turn.current !== mine) return;
      setChosen(null); setProblem(errorMessage(err));
    }
  };

  const publish = async () => {
    if (chosen?.state !== "read") return;
    setBusy(true); setProblem(null);
    try {
      const done = await ask<Checked>("/publish", { uploadId: chosen.uploadId, notes: notes.trim() });
      took(done.releases);
      if (done.published) { toast({ title: `Version ${named(done)} is out`, description: "Devices are offered it the next time the app is opened." }); clear(); }
      else setChosen({ ...chosen, found: done });
    } catch (err) { setProblem(errorMessage(err)); }
    finally { setBusy(false); }
  };
  const saveNotes = async () => {
    if (!editing) return;
    setBusy(true);
    try { took((await ask<{ releases: Release[] }>("/notes", { versionCode: editing.versionCode, notes: edited.trim() })).releases); setEditing(null); }
    catch (err) { toast({ title: "Not saved", description: errorMessage(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };
  const withdraw = async () => {
    if (!leaving) return;
    setBusy(true);
    try {
      took((await ask<{ releases: Release[] }>("/withdraw", { versionCode: leaving.versionCode })).releases);
      toast({ title: `Version ${named(leaving)} was taken back` }); setLeaving(null);
    } catch (err) { toast({ title: "Not taken back", description: errorMessage(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  const d = list.data;
  const latest = d?.releases[0];
  const found = chosen?.state === "read" ? chosen.found : null;
  return (
    <>
      <PageHeader title="TV app" description="Upload each new version of the app here. The site reads the version number from the file, offers it to every device, and keeps a log of what changed." />
      {list.isError ? <ErrorState message={errorMessage(list.error)} onRetry={() => list.refetch()} /> : (
        <div className="grid items-start gap-5 lg:grid-cols-[1fr_340px]">
          <div className="space-y-5">
            <Panel title="Publish a new version">
              <input ref={picker} type="file" accept=".apk,application/vnd.android.package-archive" className="hidden" onChange={onFile} data-testid="input-app-file" />
              {!chosen ? (
                <div className="flex flex-wrap items-center gap-3">
                  <Button onClick={() => picker.current?.click()} disabled={!d} data-testid="button-choose-app"><Upload className="mr-1.5 h-4 w-4" />Choose the app file</Button>
                  <span className="text-sm text-muted-foreground">The .apk file, up to 100 MB.</span>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 rounded-lg border border-border p-3">
                    <Smartphone className="h-5 w-5 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium" data-testid="text-app-file">{chosen.name}</div>
                      <div className="text-xs text-muted-foreground" data-testid="status-app-file">
                        {chosen.state === "sending" ? `Uploading… ${chosen.sent}%` : chosen.state === "reading" ? "Reading the version from the file…"
                          : `Version ${named(chosen.found)} (build ${chosen.found.versionCode}) · ${mb(chosen.found.size)}`}
                      </div>
                      {chosen.state === "sending" && <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-foreground transition-[width]" style={{ width: `${chosen.sent}%` }} /></div>}
                    </div>
                    <Button variant="ghost" size="sm" onClick={clear} disabled={busy} data-testid="button-remove-app">Remove</Button>
                  </div>
                  {found?.problem && <p className="rounded-lg bg-[#fee8eb] px-3 py-2 text-sm text-[#8e0b21]" role="alert" data-testid="text-app-refused">{found.problem}</p>}
                  {found && !found.problem && (
                    <>
                      <div>
                        <label htmlFor="notes" className="mb-1.5 block text-sm font-medium">What changed in {named(found)}</label>
                        <Textarea id="notes" value={notes} onChange={(e) => setNotes(e.target.value.slice(0, MAX_NOTES))} rows={4} data-testid="input-app-notes"
                          placeholder="For example: Subtitles on films, faster channel starts, darker Live TV colours." />
                        <div className="mt-1 flex justify-between text-xs text-muted-foreground">
                          <span>Shown on the TV when the update is offered, and kept in the log below.</span>
                          <span className="num">{notes.length}/{MAX_NOTES}</span>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <Button onClick={publish} disabled={busy || !notes.trim()} data-testid="button-publish-app">{busy ? "Publishing…" : `Publish ${named(found)}`}</Button>
                        <span className="text-sm text-muted-foreground">{found.replaces ? `Replaces ${named(found.replaces)} as the version devices are offered.` : "This will be the first version in the log."}</span>
                      </div>
                    </>
                  )}
                </div>
              )}
              {problem && <p className="mt-3 text-sm text-destructive" role="alert" data-testid="text-app-problem">{problem}</p>}
            </Panel>

            <Panel title="Versions" flush aside={d && d.releases.length > 0 ? <span className="text-xs text-muted-foreground">{d.releases.length} published</span> : undefined}>
              {!d ? <div className="space-y-3 p-4"><Bar className="h-10" /><Bar className="h-10" /></div>
                : d.releases.length === 0 ? (
                  <EmptyState icon={<Smartphone className="h-5 w-5" />} title="No versions published here yet">
                    {d.byHand ? "The app file you put in App Storage by hand is still being served. Upload it here once and it joins the log." : "Upload the app file above to start the log."}
                  </EmptyState>
                ) : (
                  <ul className="divide-y divide-border" data-testid="list-app-versions">
                    {d.releases.map((r, i) => (
                      <li key={r.versionCode} className="p-4" data-testid={`row-app-version-${r.versionCode}`}>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-[15px] font-semibold">Version {named(r)}</span>
                          {i === 0 && <StatusBadge status="Offered to devices" tone="success" />}
                          <span className="num text-xs text-muted-foreground" title={formatDateTime(r.at)}>build {r.versionCode} · {mb(r.size)} · {formatDateTime(r.at)} ({relativeTime(r.at)})</span>
                        </div>
                        <p className="mt-1.5 whitespace-pre-line text-sm">{r.notes}</p>
                        <div className="mt-2 flex flex-wrap gap-1">
                          <Button asChild variant="ghost" size="sm"><a href={`/api/tv/app?v=${r.versionCode}`} data-testid={`link-app-download-${r.versionCode}`}><Download className="mr-1.5 h-3.5 w-3.5" />Download</a></Button>
                          <Button variant="ghost" size="sm" onClick={() => { setEditing(r); setEdited(r.notes); }} data-testid={`button-app-notes-${r.versionCode}`}><Pencil className="mr-1.5 h-3.5 w-3.5" />Edit notes</Button>
                          <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setLeaving(r)} data-testid={`button-app-withdraw-${r.versionCode}`}><Trash2 className="mr-1.5 h-3.5 w-3.5" />Take back</Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
            </Panel>
          </div>

          <div className="space-y-5">
            <Panel title="What devices get">
              {!d ? <Bar className="h-20" /> : (
                <dl className="space-y-3 text-sm">
                  <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Offered now</dt>
                    <dd className="font-medium" data-testid="text-app-current">{latest ? `${named(latest)} (build ${latest.versionCode})` : d.byHand ? "The file added by hand" : "Nothing yet"}</dd></div>
                  <div><dt className="mb-1 text-muted-foreground">Address for a first install</dt>
                    <dd><CopyId value={d.download} label="Address" /></dd></div>
                </dl>
              )}
              <p className="mt-4 border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
                Type the address into the Downloader app on a Fire Stick or Android TV to install the app for the first time. After that the app updates itself: it checks here each time it opens.
              </p>
            </Panel>
            <Panel title="Before you upload">
              <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                <li>Each new file needs a higher version number than the last one, set in the app before it is built.</li>
                <li>It has to be signed with the same key as every version before it, or devices will refuse it. The page checks both for you.</li>
                <li>Taking a version back stops it being offered. It does not remove it from devices that already installed it.</li>
              </ul>
            </Panel>
          </div>
        </div>
      )}

      <Dialog open={!!editing} onOpenChange={(open) => { if (!open && !busy) setEditing(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Notes for version {editing ? named(editing) : ""}</DialogTitle>
            <DialogDescription>Devices that have not updated yet see these words when the update is offered.</DialogDescription></DialogHeader>
          <Textarea value={edited} onChange={(e) => setEdited(e.target.value.slice(0, MAX_NOTES))} rows={5} data-testid="input-app-notes-edit" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)} disabled={busy}>Cancel</Button>
            <Button onClick={saveNotes} disabled={busy || !edited.trim()} data-testid="button-app-notes-save">{busy ? "Saving…" : "Save notes"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!leaving} onOpenChange={(open) => { if (!open && !busy) setLeaving(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Take back version {leaving ? named(leaving) : ""}?</DialogTitle>
            <DialogDescription>
              Its file is deleted from the site and it leaves the log. {leaving && latest && leaving.versionCode === latest.versionCode
                ? (d && d.releases.length > 1 ? `Devices will be offered ${named(d.releases[1])} again; ones already on ${named(leaving)} keep it.` : "Nothing will be offered until you publish another version.")
                : "Devices are not affected, as a newer version is the one on offer."}
            </DialogDescription></DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLeaving(null)} disabled={busy}>Keep it</Button>
            <Button variant="destructive" onClick={withdraw} disabled={busy} data-testid="button-app-withdraw-confirm">{busy ? "Taking back…" : "Take it back"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export default function TvAppPage() {
  return <AdminShell><TvApp /></AdminShell>;
}
