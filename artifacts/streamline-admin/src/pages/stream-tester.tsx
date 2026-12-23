import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  useOpenStreamTest, useProbeStreamTest, usePlayStreamTest,
  useGetSavedStreamLine, useSaveStreamLine, useForgetSavedStreamLine, getGetSavedStreamLineQueryKey,
  type StreamTestSource, type StreamTestOpened,
} from "@workspace/api-client-react";
import { Bookmark, FlaskConical, ListChecks, Loader2, MonitorPlay, Play } from "lucide-react";
import { LinePicker } from "@/components/admin/line-picker";
import { useQueryClient } from "@tanstack/react-query";
import { AdminShell } from "@/components/admin/shell";
import { ErrorState, PageHeader, Panel } from "@/components/admin/bits";
import { type NowPlaying } from "@/components/admin/stream-player";
import { NowShowing, StreamGuide, SKY, type Outcome } from "@/components/admin/stream-guide";
import { holdLine } from "@/lib/stream-handoff";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { errorMessage, toDate } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";

const inputClass = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary";

function LineSummary({ opened, children }: { opened: StreamTestOpened; children?: ReactNode }) {
  const a = opened.account;
  const facts: [string, string][] = opened.host ? [["Server", opened.host]] : [];  // the site's own server is not named
  if (a.known) {
    facts.push(["Status", (a.status || "Unknown") + (a.trial ? " · trial" : "")]);
    facts.push(["Expires", a.expiresAt ? toDate(a.expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "No expiry reported"]);
    facts.push(["Connections", `${a.activeConnections} in use of ${a.maxConnections}`]);
  }
  const active = a.known && a.status.toLowerCase() === "active";
  return (
    <Panel className="mb-4">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
        {a.known && <span className={cn("rounded-full px-2.5 py-1 text-xs font-semibold", active ? "bg-[#e6f6ec] text-[#18794e]" : "bg-[#fde8e8] text-[#b42318]")} data-testid="text-line-status">{active ? "Line is active" : `Line is ${a.status.toLowerCase() || "not active"}`}</span>}
        {facts.map(([label, value]) => (
          <div key={label}><div className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</div><div className="text-sm font-medium">{value}</div></div>
        ))}
        {children && <div className="flex flex-wrap items-center gap-2 lg:ml-auto">{children}</div>}
      </div>
      {!a.known && opened.mode === "playlist" && <p className="mt-3 text-sm text-muted-foreground">This server does not report the line's status, so the channels and VOD below come from the M3U file itself.</p>}
      {a.known && a.maxConnections > 0 && a.activeConnections >= a.maxConnections && (
        <p className="mt-3 text-sm text-[#8a5a00]">Every connection on this line is in use right now. Tests may be refused, or may interrupt whoever is watching.</p>
      )}
    </Panel>
  );
}

export default function StreamTesterPage() {
  usePageMeta("Stream player", "Watch and test a line's channels, movies and TV shows.");
  const open = useOpenStreamTest();
  const probe = useProbeStreamTest();
  const player = usePlayStreamTest();
  const [playing, setPlaying] = useState<NowPlaying | null>(null);
  const [how, setHow] = useState<"link" | "login">("login");
  const [link, setLink] = useState("");
  const [server, setServer] = useState(() => { try { return localStorage.getItem("stream-tester-server") || ""; } catch { return ""; } });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState<{ source: StreamTestSource; opened: StreamTestOpened; run: number } | null>(null);
  const [single, setSingle] = useState<Outcome | undefined>();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const savedLine = useGetSavedStreamLine({ query: { queryKey: getGetSavedStreamLineQueryKey(), staleTime: Infinity, retry: false } });
  const saveLine = useSaveStreamLine();
  const forgetLine = useForgetSavedStreamLine();
  const setSaved = (value: { saved: boolean; host: string }) => queryClient.setQueryData(getGetSavedStreamLineQueryKey(), value);
  const openedSaved = useRef(false);
  // Lines play from the site's own server unless a custom URL is given; the server's address is never shown.
  const [custom, setCustom] = useState(() => Boolean(server));
  const login = (name: string, pass: string): StreamTestSource => ({ ...(custom && server.trim() && { server: server.trim() }), username: name, password: pass });
  const ready = how === "link" ? link.trim().length > 0 : Boolean(username.trim() && password && (!custom || server.trim()));

  const testSingle = async (source: StreamTestSource) => {
    setSingle("running");
    try { setSingle(await probe.mutateAsync({ data: { ...source, kind: "direct" } })); }
    catch (e) { setSingle({ failed: errorMessage(e) }); }
  };
  const watchSingle = async (source: StreamTestSource) => {
    setSingle("running");
    try {
      const result = await player.mutateAsync({ data: { ...source, kind: "direct" } });
      setSingle(result);
      if (result.ok && result.ticket) setPlaying({ ...result, live: result.format === "MPEG-TS" });
    } catch (e) { setSingle({ failed: errorMessage(e) }); }
  };
  const start = (source: StreamTestSource) => {
    openedSaved.current = true; // a line is being opened by hand: the saved one must not open over it
    setSession(null); setSingle(undefined); setPlaying(null); setFormOpen(false); saveLine.reset();
    open.mutate({ data: source }, {
      onSuccess: (opened) => {
        setSession({ source, opened, run: Date.now() });
        // Ticked "Remember this line": keep it, so next time the page opens it without any typing.
        if (remember && !source.saved && opened.mode !== "stream") saveLine.mutate({ data: source }, { onSuccess: setSaved });
        if (opened.mode === "stream") void testSingle(source);
      },
    });
  };
  const [picking, setPicking] = useState(false);
  // Ticked by default until a line is remembered; after that it is a choice, so testing a customer's line does not replace yours.
  const [chosen, setRemember] = useState<boolean | null>(null);
  const remember = chosen ?? !savedLine.data?.saved;
  const urlBox = useRef<HTMLInputElement>(null);
  // A subscription picked from the site's own list: its login is filled in, and it opens straight away when the URL is already there.
  const pick = (line: { username: string; password: string }) => {
    setPicking(false); setHow("login"); setUsername(line.username); setPassword(line.password);
    if (line.password && (!custom || server.trim())) start(login(line.username, line.password));
    else window.setTimeout(() => urlBox.current?.focus(), 50);
  };
  const check = (e: FormEvent) => {
    e.preventDefault();
    if (how === "login") { try { if (custom && server.trim()) localStorage.setItem("stream-tester-server", server.trim()); else localStorage.removeItem("stream-tester-server"); } catch { /* private browsing */ } }
    start(how === "link" ? { link: link.trim() } : login(username.trim(), password));
  };
  // The saved line opens by itself, once, so its channels and VOD are there as soon as the page is.
  useEffect(() => {
    if (savedLine.data?.saved && !openedSaved.current) { openedSaved.current = true; start({ saved: true }); }
  }, [savedLine.data?.saved]); // eslint-disable-line react-hooks/exhaustive-deps
  const usingSaved = Boolean(session?.source.saved);
  const [formOpen, setFormOpen] = useState(false);
  // The form steps aside once a line is on screen, so the guide starts near the top of the page.
  const formShown = formOpen || (!session && !open.isPending && savedLine.isFetched && !savedLine.data?.saved);
  const removeSaved = () => { if (window.confirm("Remove the saved line from the stream player?")) forgetLine.mutate(undefined, { onSuccess: (value) => { setSaved(value); if (usingSaved) setSession(null); } }); };
  const otherLine = <Button size="sm" variant="outline" onClick={() => setFormOpen(!formOpen)} data-testid="button-other-line">{formOpen ? "Hide the form" : "Test another line"}</Button>;

  return (
    <AdminShell>
      <PageHeader title="Stream player" description="Watch a line's live channels, movies and TV shows here, and test whether they really work." />

      {savedLine.data?.saved && !usingSaved && (
        <Panel className="mb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm">
              <Bookmark className="h-4 w-4 text-muted-foreground" />
              <span><span className="font-medium">Saved line</span>{savedLine.data.host ? ` · ${savedLine.data.host}` : ""}</span>
            </div>
            <div className="flex gap-2">
              <Button size="sm" disabled={open.isPending} onClick={() => start({ saved: true })} data-testid="button-open-saved">
                {open.isPending && open.variables?.data.saved ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <MonitorPlay className="mr-1.5 h-4 w-4" />} Open saved line
              </Button>
              <Button size="sm" variant="outline" disabled={forgetLine.isPending} onClick={removeSaved} data-testid="button-forget-saved">Remove</Button>
              {!session && otherLine}
            </div>
          </div>
          {forgetLine.isError && <p className="mt-2 text-sm text-[#b42318]" role="alert">{errorMessage(forgetLine.error)}</p>}
        </Panel>
      )}

      {formShown && (
      <Panel className="mb-4">
        <div className="mb-3 flex flex-wrap gap-2">
          {([["login", "Username and password"], ["link", "M3U or stream link instead"]] as const).map(([value, label]) => (
            <button key={value} type="button" onClick={() => setHow(value)} aria-pressed={how === value} data-testid={`tab-source-${value}`}
              className={cn("rounded-full border px-3 py-1.5 text-sm", how === value ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:bg-muted")}>{label}</button>
          ))}
          <button type="button" onClick={() => setPicking(true)} className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm font-medium hover:bg-muted" data-testid="button-pick-line">
            <ListChecks className="h-4 w-4" /> Choose from subscriptions
          </button>
        </div>
        <form onSubmit={check} className="flex flex-col gap-3 lg:flex-row lg:items-end">
          {how === "link" ? (
            <label className="grow text-sm">
              <span className="mb-1 block text-xs text-muted-foreground">M3U link, or the link of one stream</span>
              <input value={link} onChange={(e) => setLink(e.target.value)} maxLength={2000} placeholder="http://server:port/get.php?username=…&password=…&type=m3u_plus" autoComplete="off" spellCheck={false} className={inputClass} data-testid="input-stream-link" />
            </label>
          ) : (
            <>
{custom && (
              <label className="grow text-sm"><span className="mb-1 block text-xs text-muted-foreground">URL</span>
                <input ref={urlBox} value={server} onChange={(e) => setServer(e.target.value)} maxLength={300} placeholder="http://server:port" inputMode="url" autoComplete="off" spellCheck={false} className={inputClass} data-testid="input-stream-server" /></label>
              )}
              <label className="grow text-sm"><span className="mb-1 block text-xs text-muted-foreground">Username</span>
                <input value={username} onChange={(e) => setUsername(e.target.value)} maxLength={200} autoComplete="off" spellCheck={false} className={inputClass} data-testid="input-stream-username" /></label>
              <label className="grow text-sm"><span className="mb-1 block text-xs text-muted-foreground">Password</span>
                <input value={password} onChange={(e) => setPassword(e.target.value)} maxLength={200} autoComplete="off" spellCheck={false} className={inputClass} data-testid="input-stream-password" /></label>
            </>
          )}
          <Button type="submit" disabled={!ready || open.isPending} data-testid="button-check-line">
            {open.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <MonitorPlay className="mr-1.5 h-4 w-4" />} Check
          </Button>
        </form>
        {how === "login" && (
          <button type="button" onClick={() => { setCustom(!custom); if (!custom) window.setTimeout(() => urlBox.current?.focus(), 50); }} className="mt-3 block text-xs font-medium text-primary hover:underline" data-testid="button-custom-url">
            {custom ? "Use the default server instead" : "Use a custom URL"}
          </button>
        )}
        <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="h-4 w-4 accent-primary" data-testid="checkbox-remember-line" />
          {savedLine.data?.saved ? "Remember this line instead of the saved one" : "Remember this line, so I don't have to enter it again"}
        </label>
        <p className="mt-3 text-xs text-muted-foreground">Choose from subscriptions fills in a customer's username and password. Lines play from the default server unless you give a custom URL. A remembered line is stored encrypted on this site and opens by itself next time; it replaces the one remembered before. Each test opens the stream for a few seconds on this line, so on a one-connection line it can interrupt whoever is watching.</p>
      </Panel>
      )}

      {open.isError && <ErrorState title="Couldn't check this line" message={errorMessage(open.error)} />}

      {session && (
        <>
          <LineSummary opened={session.opened}>
            {usingSaved && (
              <>
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Bookmark className="h-3.5 w-3.5" /> Saved line</span>
                <Button size="sm" variant="outline" disabled={open.isPending} onClick={() => start({ saved: true })} data-testid="button-open-saved">Reload</Button>
                <Button size="sm" variant="outline" disabled={forgetLine.isPending} onClick={removeSaved} data-testid="button-forget-saved">Remove</Button>
              </>
            )}
            {otherLine}
          </LineSummary>
          {!usingSaved && session.opened.mode !== "stream" && (
            <div className="mb-4 flex flex-wrap items-center gap-3">
              <Button size="sm" variant="outline" disabled={saveLine.isPending || saveLine.isSuccess}
                onClick={() => saveLine.mutate({ data: session.source }, { onSuccess: setSaved })} data-testid="button-save-line">
                <Bookmark className="mr-1.5 h-4 w-4" /> {saveLine.isSuccess ? "Saved" : savedLine.data?.saved ? "Save this line instead" : "Save this line"}
              </Button>
              <span className="text-xs text-muted-foreground">{saveLine.isSuccess ? "This line now opens by itself whenever you come to this page." : "Keeps this line on the stream tester, so you never have to enter it again."}</span>
              {saveLine.isError && <span className="text-sm text-[#b42318]" role="alert">{errorMessage(saveLine.error)}</span>}
            </div>
          )}
          {session.opened.mode === "stream" ? (
            <div className="rounded-2xl p-4" style={{ background: SKY }}>
              <NowShowing playing={playing} waiting={single === "running" && !playing} title={playing?.name || "This stream"} sub={session.opened.host} outcome={single} onStop={() => setPlaying(null)}>
                <Button size="sm" variant="secondary" disabled={single === "running"} onClick={() => void testSingle(session.source)} data-testid="button-test-single"><FlaskConical className="mr-1 h-3.5 w-3.5" /> Test again</Button>
                <Button size="sm" disabled={single === "running"} onClick={() => void watchSingle(session.source)} data-testid="button-play-single"><Play className="mr-1 h-3.5 w-3.5" /> Play</Button>
              </NowShowing>
            </div>
          ) : (
            <StreamGuide key={session.run} source={session.source} opened={session.opened} onFull={() => { holdLine({ source: session.source, opened: session.opened }); navigate("/stream-tester/tv"); }} />
          )}
        </>
      )}
      <LinePicker open={picking} onClose={() => setPicking(false)} onPick={pick} />
    </AdminShell>
  );
}
