import { useState, type FormEvent } from "react";
import {
  useOpenStreamTest, useListStreamTest, useProbeStreamTest, usePlayStreamTest,
  type StreamTestSource, type StreamTestOpened, type StreamTestItem, type StreamTestResult, type StreamTestListInputKind, type StreamTestCategory,
} from "@workspace/api-client-react";
import { CheckCircle2, Film, FlaskConical, Loader2, MonitorPlay, Play, Radio, Search, Shuffle, Tv, XCircle } from "lucide-react";
import { AdminShell } from "@/components/admin/shell";
import { ErrorState, PageHeader, Panel } from "@/components/admin/bits";
import { StreamPlayer, type NowPlaying } from "@/components/admin/stream-player";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { errorMessage, toDate } from "@/lib/format";
import { usePageMeta } from "@/lib/meta";

type Kind = StreamTestListInputKind;
type Outcome = StreamTestResult | { failed: string } | "running";

const SECTIONS: { kind: Kind; title: string; count: "live" | "movies" | "series"; icon: typeof Tv; hint: string }[] = [
  { kind: "live", title: "Live channels", count: "live", icon: Radio, hint: "Channel name" },
  { kind: "movie", title: "VOD · Movies", count: "movies", icon: Film, hint: "Movie title" },
  { kind: "series", title: "VOD · TV Shows", count: "series", icon: Tv, hint: "Show name" },
];
const inputClass = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary";

function ResultLine({ outcome }: { outcome: Outcome | undefined }) {
  if (!outcome) return null;
  if (outcome === "running") return <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Testing…</span>;
  if ("failed" in outcome) return <span className="flex items-start gap-1.5 text-xs text-[#b42318]"><XCircle className="mt-px h-3.5 w-3.5 shrink-0" /> {outcome.failed}</span>;
  if (!outcome.ok) {
    return (
      <span className="flex items-start gap-1.5 text-xs text-[#b42318]" data-testid="text-stream-failed">
        <XCircle className="mt-px h-3.5 w-3.5 shrink-0" />
        <span>{outcome.verdict}{outcome.status ? ` (HTTP ${outcome.status})` : ""}{outcome.host ? ` · ${outcome.host}` : ""}</span>
      </span>
    );
  }
  return (
    <span className="flex items-start gap-1.5 text-xs text-[#18794e]" data-testid="text-stream-ok">
      <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0" />
      <span>
        Plays · {outcome.format}{outcome.hls ? " (HLS)" : ""}{outcome.tracks ? ` · ${outcome.tracks}` : ""} · started in {outcome.firstByteMs} ms
        {outcome.host ? ` · ${outcome.host}` : ""}
      </span>
    </span>
  );
}

function Section({ source, kind, title, icon: Icon, hint, known, onPlay }: { source: StreamTestSource; kind: Kind; title: string; icon: typeof Tv; hint: string; known: number; onPlay: (playing: NowPlaying) => void }) {
  const list = useListStreamTest();
  const probe = useProbeStreamTest();
  const player = usePlayStreamTest();
  const [typed, setTyped] = useState("");
  const [items, setItems] = useState<StreamTestItem[]>([]);
  const [summary, setSummary] = useState("");
  const [total, setTotal] = useState(known);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [categories, setCategories] = useState<StreamTestCategory[] | null>(null);
  const [category, setCategory] = useState("");

  const test = async (item: StreamTestItem) => {
    setOutcomes((old) => ({ ...old, [item.id]: "running" }));
    try {
      const result = await probe.mutateAsync({ data: { ...source, kind, id: item.id } });
      setOutcomes((old) => ({ ...old, [item.id]: result }));
    } catch (e) {
      setOutcomes((old) => ({ ...old, [item.id]: { failed: errorMessage(e) } }));
    }
  };
  // Play tests the stream first, so a broken one shows its reason here instead of an empty player.
  const watch = async (item: StreamTestItem) => {
    setOutcomes((old) => ({ ...old, [item.id]: "running" }));
    try {
      const result = await player.mutateAsync({ data: { ...source, kind, id: item.id } });
      setOutcomes((old) => ({ ...old, [item.id]: result }));
      if (result.ok && result.ticket) onPlay({ ...result, live: kind === "live" });
    } catch (e) {
      setOutcomes((old) => ({ ...old, [item.id]: { failed: errorMessage(e) } }));
    }
  };
  // Tests run one after another: each one uses a connection on the line for a few seconds.
  const fetchItems = async (q: string, limit: number, random: boolean, within = category) => {
    setBusy(true); setProblem("");
    try {
      const found = await list.mutateAsync({ data: { ...source, kind, limit, shuffle: random, ...(q && { q }), ...(within && { category: within }) } });
      setItems(found.items); setOutcomes({}); setTotal(found.total); setCategories(found.categories);
      const where = within ? ` in ${within}` : "";
      setSummary(random ? `${found.items.length} picked at random${where}` : `${found.matched.toLocaleString()} ${q ? (found.matched === 1 ? "match" : "matches") : found.matched === 1 ? "entry" : "entries"}${where}${found.matched > found.items.length ? `, first ${found.items.length} shown` : ""}`);
      if (random) for (const item of found.items) await test(item);
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const search = (e: FormEvent) => { e.preventDefault(); if (typed.trim() || category) void fetchItems(typed.trim().slice(0, 80), 25, false); };
  const choose = (name: string) => { setCategory(name); void fetchItems(typed.trim().slice(0, 80), 25, false, name); };
  const loadCategories = () => { if (!categories && !busy) void fetchItems("", 1, false, "").then(() => { setItems([]); setSummary(""); }); };
  const testAll = async () => { setBusy(true); try { for (const item of items) await test(item); } finally { setBusy(false); } };
  const passed = items.filter((item) => { const o = outcomes[item.id]; return o && o !== "running" && "ok" in o && o.ok; }).length;
  const done = items.filter((item) => { const o = outcomes[item.id]; return o && o !== "running"; }).length;

  return (
    <Panel title={<span className="flex items-center gap-2"><Icon className="h-4 w-4 text-muted-foreground" /> {title}</span>}
      aside={<span className="num text-xs text-muted-foreground" data-testid={`text-count-${kind}`}>{total >= 0 ? `${total.toLocaleString()} on this line` : ""}</span>}>
      <div className="flex flex-wrap gap-2">
        <form onSubmit={search} className="flex min-w-0 grow gap-2">
          <div className="relative grow">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder={hint} aria-label={`Search ${title}`} className={cn(inputClass, "pl-8")} data-testid={`input-search-${kind}`} />
          </div>
          <Button type="submit" variant="outline" disabled={busy || !(typed.trim() || category)} data-testid={`button-search-${kind}`}>Search</Button>
        </form>
        <Button variant="outline" disabled={busy} onClick={() => void fetchItems("", 5, true)} data-testid={`button-random-${kind}`}>
          <Shuffle className="mr-1.5 h-4 w-4" /> Test 5 at random
        </Button>
      </div>
      <select value={category} onChange={(e) => choose(e.target.value)} onFocus={loadCategories} onMouseDown={loadCategories} disabled={busy} aria-label={`${title} category`}
        className={cn(inputClass, "mt-2")} data-testid={`select-category-${kind}`}>
        <option value="">{categories ? `All categories (${categories.length})` : "All categories"}</option>
        {category && !categories?.some((c) => c.name === category) && <option value={category}>{category}</option>}
        {categories?.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count.toLocaleString()})</option>)}
      </select>
      {problem && <p className="mt-3 text-sm text-[#b42318]" role="alert">{problem}</p>}
      {busy && !items.length && !problem && <p className="mt-3 flex items-center gap-1.5 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Reading the list from the server…</p>}
      {items.length > 0 && (
        <>
          <div className="mt-4 flex items-center justify-between gap-3 text-xs text-muted-foreground">
            <span>{summary}{done > 0 && ` · ${passed} of ${done} played`}</span>
            <button type="button" disabled={busy} onClick={() => void testAll()} className="font-medium text-primary hover:underline disabled:opacity-50" data-testid={`button-test-all-${kind}`}>Test all shown</button>
          </div>
          <ul className="mt-2 divide-y divide-border/60">
            {items.map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{item.name}</div>
                  {item.category && !category && <div className="truncate text-[11px] uppercase tracking-wide text-muted-foreground">{item.category}</div>}
                  <ResultLine outcome={outcomes[item.id]} />
                </div>
                <div className="flex shrink-0 gap-1.5">
                  <Button size="sm" variant="outline" disabled={busy || outcomes[item.id] === "running"} onClick={() => void test(item)} data-testid={`button-test-${kind}-${item.id}`}>
                    <FlaskConical className="mr-1 h-3.5 w-3.5" /> Test
                  </Button>
                  <Button size="sm" disabled={busy || outcomes[item.id] === "running"} onClick={() => void watch(item)} data-testid={`button-play-${kind}-${item.id}`}>
                    <Play className="mr-1 h-3.5 w-3.5" /> Play
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {!items.length && summary && !busy && <p className="mt-3 text-sm text-muted-foreground">Nothing found.</p>}
    </Panel>
  );
}

function LineSummary({ opened }: { opened: StreamTestOpened }) {
  const a = opened.account;
  const facts: [string, string][] = [["Server", opened.host]];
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
      </div>
      {!a.known && opened.mode === "playlist" && <p className="mt-3 text-sm text-muted-foreground">This server does not report the line's status, so the channels and VOD below come from the M3U file itself.</p>}
      {a.known && a.maxConnections > 0 && a.activeConnections >= a.maxConnections && (
        <p className="mt-3 text-sm text-[#8a5a00]">Every connection on this line is in use right now. Tests may be refused, or may interrupt whoever is watching.</p>
      )}
    </Panel>
  );
}

export default function StreamTesterPage() {
  usePageMeta("Stream tester", "Check that a line's channels and VOD play.");
  const open = useOpenStreamTest();
  const probe = useProbeStreamTest();
  const player = usePlayStreamTest();
  const [playing, setPlaying] = useState<NowPlaying | null>(null);
  const [how, setHow] = useState<"link" | "login">("link");
  const [link, setLink] = useState("");
  const [server, setServer] = useState(() => { try { return localStorage.getItem("stream-tester-server") || ""; } catch { return ""; } });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState<{ source: StreamTestSource; opened: StreamTestOpened; run: number } | null>(null);
  const [single, setSingle] = useState<Outcome | undefined>();
  const ready = how === "link" ? link.trim().length > 0 : Boolean(server.trim() && username.trim() && password);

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
  const check = (e: FormEvent) => {
    e.preventDefault();
    const source: StreamTestSource = how === "link" ? { link: link.trim() } : { server: server.trim(), username: username.trim(), password };
    if (how === "login") { try { localStorage.setItem("stream-tester-server", server.trim()); } catch { /* private browsing */ } }
    setSession(null); setSingle(undefined);
    open.mutate({ data: source }, {
      onSuccess: (opened) => {
        setSession({ source, opened, run: Date.now() });
        if (opened.mode === "stream") void testSingle(source);
      },
    });
  };

  return (
    <AdminShell>
      <PageHeader title="Stream tester" description="Check a line's M3U and whether its live channels, movies and TV shows actually play. The test is run from this site's server, the way a player would open the stream." />

      <Panel className="mb-4">
        <div className="mb-3 flex gap-2">
          {([["link", "M3U or stream link"], ["login", "Server, username and password"]] as const).map(([value, label]) => (
            <button key={value} type="button" onClick={() => setHow(value)} aria-pressed={how === value} data-testid={`tab-source-${value}`}
              className={cn("rounded-full border px-3 py-1.5 text-sm", how === value ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card hover:bg-muted")}>{label}</button>
          ))}
        </div>
        <form onSubmit={check} className="flex flex-col gap-3 lg:flex-row lg:items-end">
          {how === "link" ? (
            <label className="grow text-sm">
              <span className="mb-1 block text-xs text-muted-foreground">M3U link, or the link of one stream</span>
              <input value={link} onChange={(e) => setLink(e.target.value)} maxLength={2000} placeholder="http://server:port/get.php?username=…&password=…&type=m3u_plus" autoComplete="off" spellCheck={false} className={inputClass} data-testid="input-stream-link" />
            </label>
          ) : (
            <>
              <label className="grow text-sm"><span className="mb-1 block text-xs text-muted-foreground">Server</span>
                <input value={server} onChange={(e) => setServer(e.target.value)} maxLength={300} placeholder="http://server:port" autoComplete="off" spellCheck={false} className={inputClass} data-testid="input-stream-server" /></label>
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
        <p className="mt-3 text-xs text-muted-foreground">Nothing you enter here is saved. Each test opens the stream for a few seconds on this line, so on a one-connection line it can interrupt whoever is watching.</p>
      </Panel>

      {open.isError && <ErrorState title="Couldn't check this line" message={errorMessage(open.error)} />}

      {session && (
        <>
          <LineSummary opened={session.opened} />
          {session.opened.mode === "stream" ? (
            <Panel title="This stream">
              <div className="flex items-start justify-between gap-3">
                <ResultLine outcome={single} />
                <div className="flex shrink-0 gap-1.5">
                  <Button size="sm" variant="outline" disabled={single === "running"} onClick={() => void testSingle(session.source)} data-testid="button-test-single"><FlaskConical className="mr-1 h-3.5 w-3.5" /> Test again</Button>
                  <Button size="sm" disabled={single === "running"} onClick={() => void watchSingle(session.source)} data-testid="button-play-single"><Play className="mr-1 h-3.5 w-3.5" /> Play</Button>
                </div>
              </div>
            </Panel>
          ) : (
            <div className="grid gap-4 xl:grid-cols-3">
              {SECTIONS.map((s) => (
                <Section key={`${session.run}-${s.kind}`} source={session.source} kind={s.kind} title={s.title} icon={s.icon} hint={s.hint} known={session.opened.counts[s.count]} onPlay={setPlaying} />
              ))}
            </div>
          )}
        </>
      )}
      <StreamPlayer playing={playing} onClose={() => setPlaying(null)} />
    </AdminShell>
  );
}
