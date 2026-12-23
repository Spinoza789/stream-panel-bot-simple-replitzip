import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  useListStreamTest, useProbeStreamTest, usePlayStreamTest, useGetStreamTestSeries, useGetStreamTestEpg,
  type StreamTestSource, type StreamTestOpened, type StreamTestItem, type StreamTestResult, type StreamTestListInputKind, type StreamTestCategory,
  type StreamTestSeries, type StreamTestEpisode, type StreamTestProgramme,
} from "@workspace/api-client-react";
import { ArrowLeft, Check, ChevronLeft, Copy, Download, Film, FlaskConical, Loader2, Maximize2, Play, Radio, Search, Shuffle, Square, Star, Tv } from "lucide-react";
import { StreamScreen, browserTrouble, saveForVlc, type NowPlaying } from "@/components/admin/stream-player";
import { cn } from "@/lib/utils";
import { errorMessage } from "@/lib/format";

type Kind = StreamTestListInputKind;
export type Outcome = StreamTestResult | { failed: string } | "running";
type Current = { kind: Kind; item: StreamTestItem; episode?: StreamTestEpisode; season?: string };

const SECTIONS: { kind: Kind; title: string; all: string; count: "live" | "movies" | "series"; icon: typeof Tv; hint: string }[] = [
  { kind: "live", title: "TV Guide", all: "All channels", count: "live", icon: Radio, hint: "Search channels" },
  { kind: "movie", title: "Movies", all: "All movies", count: "movies", icon: Film, hint: "Search movies" },
  { kind: "series", title: "TV Shows", all: "All shows", count: "series", icon: Tv, hint: "Search shows" },
];
const PAGE = 50;
// A deep-blue television look: navy fading to bright blue, white focus tiles and a warm-to-cool accent line.
export const SKY = "linear-gradient(165deg,#000a2e 0%,#001a57 45%,#0036a3 100%)";
export const SPECTRUM = "linear-gradient(90deg,#ff9e00,#ff0d55,#9d00d9,#0072ff)";
const ghost = "inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/5 px-3 py-1.5 text-xs font-medium text-white/90 hover:bg-white/15 disabled:opacity-40";
const hour = (unix: number) => new Date(unix * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** A poster or logo, fetched through this site so plain-http artwork still loads; a tile with initials stands in when there is none. */
export function Picture({ src, name, className, contain }: { src?: string; name: string; className?: string; contain?: boolean }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  if (!src || broken) {
    const initials = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join("").toUpperCase();
    return <div className={cn("grid place-items-center bg-white/10 text-sm font-semibold text-white/50", className)} aria-hidden>{initials || "?"}</div>;
  }
  return <img src={`/api/admin/stream-test/picture?u=${encodeURIComponent(src)}`} alt="" loading="lazy" decoding="async" onError={() => setBroken(true)}
    className={cn(contain ? "object-contain" : "object-cover", "bg-white/5", className)} />;
}

/** A short verdict for a list row or the details beside the screen. */
export function Verdict({ outcome, full, dot }: { outcome: Outcome | undefined; full?: boolean; dot?: boolean }) {
  if (!outcome) return null;
  if (outcome === "running") return <span className="flex items-center gap-1.5 text-xs text-white/60"><Loader2 className="h-3.5 w-3.5 animate-spin" />{!dot && " Testing…"}</span>;
  const bad = "failed" in outcome || !outcome.ok;
  if (dot) return <span className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-bold", bad ? "bg-[#e4002b] text-white" : "bg-[#18c37d] text-[#00210f]")} title={"failed" in outcome ? outcome.failed : outcome.verdict}>{bad ? "✕ FAILED" : "✓ PLAYS"}</span>;
  if ("failed" in outcome) return <span className="text-xs text-[#ff9a8f]">{outcome.failed}</span>;
  if (!outcome.ok) {
    return <span className="text-xs text-[#ff9a8f]" data-testid="text-stream-failed">✕ {outcome.verdict}{outcome.status ? ` (HTTP ${outcome.status})` : ""}{full && outcome.host ? ` · ${outcome.host}` : ""}</span>;
  }
  return (
    <span className="text-xs text-[#5fe3a6]" data-testid="text-stream-ok">
      ● Plays · {outcome.format}{outcome.hls ? " (HLS)" : ""}{outcome.tracks ? ` · ${outcome.tracks}` : ""}
      {full && ` · started in ${outcome.firstByteMs} ms${outcome.host ? ` · ${outcome.host}` : ""}`}
    </span>
  );
}

function Progress({ programme, now, className }: { programme: StreamTestProgramme; now: number; className?: string }) {
  const done = Math.max(0, Math.min(100, ((now - programme.start) / (programme.end - programme.start)) * 100));
  return <div className={cn("h-1 overflow-hidden rounded-full bg-white/15", className)}><div className="h-full" style={{ width: `${done}%`, background: SPECTRUM }} /></div>;
}
// Servers often repeat the show and episode number in every title ("Show - S02E03 - Name"); only the name is wanted.
const plainTitle = (episode: StreamTestEpisode) => episode.title.replace(/^.*?\bS\d{1,3}\s?E\d{1,4}\b\s*[-–:.]?\s*/i, "").trim() || episode.title || `Episode ${episode.episode}`;
const onNow = (programmes: StreamTestProgramme[] | undefined, now: number) => programmes?.filter((p) => p.end > now) ?? [];

/** The screen with what is on it beside it: name, test result, the guide or the blurb, and the ways to watch it elsewhere. */
export function NowShowing({ playing, waiting, title, sub, outcome, onStop, onPrev, onNext, children, about, idle }: {
  playing: NowPlaying | null; waiting: boolean; title: string; sub?: string; outcome?: Outcome; onStop: () => void; onPrev?: () => void; onNext?: () => void;
  children?: ReactNode; about?: ReactNode; idle?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!playing) return;
    void navigator.clipboard.writeText(playing.link).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1800); }).catch(() => undefined);
  };
  const notes = playing ? browserTrouble(playing) : [];
  return (
    <div className="grid shrink-0 gap-4 md:grid-cols-[minmax(0,11fr)_minmax(0,9fr)]">
      <StreamScreen playing={playing} waiting={waiting} title={title} sub={sub} onPrev={onPrev} onNext={onNext} idle={idle} />
      <div className="flex min-h-0 min-w-0 flex-col md:max-h-[42vh] md:overflow-y-auto">
        <h2 className="truncate text-2xl font-semibold tracking-tight text-white" data-testid="text-player-title">{title}</h2>
        {sub && <p className="mt-0.5 truncate text-sm text-white/65">{sub}</p>}
        <div className="mt-2"><Verdict outcome={outcome} full /></div>
        {about}
        {notes.length > 0 && <ul className="mt-2 space-y-1 text-xs text-white/55">{notes.map((note) => <li key={note}>{note}</li>)}</ul>}
        <div className="mt-3 flex flex-wrap gap-2">
          {children}
          {playing && (
            <>
              <button type="button" className={ghost} onClick={() => saveForVlc(playing)} data-testid="button-open-vlc"><Download className="h-3.5 w-3.5" /> Open in VLC</button>
              <button type="button" className={ghost} onClick={copy} data-testid="button-copy-stream-link">{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />} Copy link</button>
              <button type="button" className={ghost} onClick={onStop} data-testid="button-stop-stream"><Square className="h-3.5 w-3.5" /> Stop</button>
            </>
          )}
        </div>
        {playing && <p className="mt-3 text-xs text-white/45">Playing here uses one connection on the line until you stop it. Keys: space, ← →, ↑ ↓, M, F, N, P.</p>}
      </div>
    </div>
  );
}

/** The line laid out like a TV service: sections, categories, the screen, a guide of channels, and walls of posters. */
export function StreamGuide({ source, opened, full, onFull, onExit }: { source: StreamTestSource; opened: StreamTestOpened; full?: boolean; onFull?: () => void; onExit?: () => void }) {
  const list = useListStreamTest();
  const probe = useProbeStreamTest();
  const player = usePlayStreamTest();
  const seriesInfo = useGetStreamTestSeries();
  const epg = useGetStreamTestEpg();
  const [kind, setKind] = useState<Kind>("live");
  const [category, setCategory] = useState("");
  const [typed, setTyped] = useState("");
  const [asked, setAsked] = useState("");
  const [items, setItems] = useState<StreamTestItem[]>([]);
  const [matched, setMatched] = useState(0);
  const [random, setRandom] = useState(false);
  const [categories, setCategories] = useState<Partial<Record<Kind, StreamTestCategory[]>>>({});
  const [totals, setTotals] = useState<Partial<Record<Kind, number>>>({});
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [playing, setPlaying] = useState<NowPlaying | null>(null);
  const [current, setCurrent] = useState<Current | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [guide, setGuide] = useState<Record<string, StreamTestProgramme[]>>({});
  const [show, setShow] = useState<{ item: StreamTestItem; info: StreamTestSeries | null; season: string; problem?: string } | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const latest = useRef(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const section = SECTIONS.find((s) => s.kind === kind)!;
  const key = (target: { kind: Kind; item: StreamTestItem; episode?: StreamTestEpisode }) => (target.episode ? `episode:${target.episode.id}` : `${target.kind}:${target.item.id}`);

  useEffect(() => { const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000); return () => window.clearInterval(timer); }, []);

  // What is on now and next, asked for a screenful of channels at a time; a channel with no guide simply shows none.
  const fetchGuide = async (ids: string[]) => {
    if (opened.mode !== "xtream" || !ids.length) return;
    try {
      const found = await epg.mutateAsync({ data: { ...source, ids } });
      setGuide((old) => { const next = { ...old }; for (const g of found.guides) if (g.programmes.length || !next[g.id]) next[g.id] = g.programmes; return next; });
    } catch { /* the guide is a nicety */ }
  };

  const fetchItems = async (of: Kind, within: string, q: string, more = false, shuffle = false) => {
    const turn = ++latest.current;
    setBusy(true); setProblem("");
    try {
      const found = await list.mutateAsync({ data: { ...source, kind: of, limit: shuffle ? 5 : PAGE, shuffle, offset: more ? items.length : 0, ...(q && { q }), ...(within && { category: within }) } });
      if (turn !== latest.current) return [];
      setItems((old) => (more ? [...old, ...found.items] : found.items));
      setMatched(found.matched); setRandom(shuffle);
      setCategories((old) => ({ ...old, [of]: found.categories }));
      setTotals((old) => ({ ...old, [of]: found.total }));
      if (of === "live") void fetchGuide(found.items.map((item) => item.id));
      return found.items;
    } catch (e) {
      if (turn === latest.current) { setProblem(errorMessage(e)); if (!more) setItems([]); }
      return [];
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  };
  useEffect(() => { void fetchItems("live", "", ""); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const browse = (of: Kind, within: string, q = "") => {
    setKind(of); setCategory(within); setTyped(q); setAsked(q); setItems([]); setShow(null);
    void fetchItems(of, within, q);
  };
  const search = (e: FormEvent) => { e.preventDefault(); const q = typed.trim().slice(0, 80); setAsked(q); setShow(null); void fetchItems(kind, category, q); };

  const test = async (target: Current) => {
    setOutcomes((old) => ({ ...old, [key(target)]: "running" }));
    try {
      const result = await probe.mutateAsync({ data: { ...source, kind: target.kind, id: target.item.id, ...(target.episode && { episode: target.episode.id }) } });
      setOutcomes((old) => ({ ...old, [key(target)]: result }));
    } catch (e) {
      setOutcomes((old) => ({ ...old, [key(target)]: { failed: errorMessage(e) } }));
    }
  };
  // Playing tests the stream first, so a broken one shows its reason instead of an empty screen.
  const watch = async (target: Current) => {
    setCurrent(target); setPlaying(null); setWaiting(true);
    setOutcomes((old) => ({ ...old, [key(target)]: "running" }));
    if (target.kind === "live") void fetchGuide([target.item.id]);
    try {
      const result = await player.mutateAsync({ data: { ...source, kind: target.kind, id: target.item.id, ...(target.episode && { episode: target.episode.id }) } });
      setOutcomes((old) => ({ ...old, [key(target)]: result }));
      if (result.ok && result.ticket) setPlaying({ ...result, live: target.kind === "live" });
    } catch (e) {
      setOutcomes((old) => ({ ...old, [key(target)]: { failed: errorMessage(e) } }));
    } finally {
      setWaiting(false);
    }
  };
  // A show opens onto its seasons; a playlist file lists episodes one by one, so those just play.
  const openShow = async (item: StreamTestItem) => {
    if (opened.mode !== "xtream") { void watch({ kind: "series", item }); return; }
    setShow({ item, info: null, season: "" });
    try {
      const info = await seriesInfo.mutateAsync({ data: { ...source, id: item.id } });
      if (!info.seasons.length) { setShow(null); void watch({ kind: "series", item }); return; }
      setShow({ item, info, season: info.seasons[0].season });
    } catch (e) {
      setShow({ item, info: null, season: "", problem: errorMessage(e) });
    }
  };
  // Tests run one after another: each one uses a connection on the line for a few seconds.
  const testThese = async (these: Current[]) => { setBusy(true); try { for (const target of these) await test(target); } finally { setBusy(false); } };
  const testRandom = async () => { const of = kind; setShow(null); const these = await fetchItems(of, category, "", false, true); setTyped(""); setAsked(""); if (these.length) await testThese(these.map((item) => ({ kind: of, item }))); };

  const season = show?.info?.seasons.find((s) => s.season === show.season);
  const shown: Current[] = show?.info ? (season?.episodes ?? []).map((episode) => ({ kind: "series" as Kind, item: show.item, episode, season: season!.season })) : kind === "series" ? [] : items.map((item) => ({ kind, item }));
  // Previous and next walk the list the current title came from: its season, or the channels and movies on screen.
  const queue: Current[] = current?.episode ? shown.filter((t) => t.episode) : current && current.kind !== "series" && current.kind === kind ? shown : [];
  const at = current ? queue.findIndex((t) => key(t) === key(current)) : -1;
  const step = (by: number) => (at >= 0 && queue[at + by] ? () => void watch(queue[at + by]) : undefined);

  const tested = show?.info ? shown : items.map((item) => ({ kind, item }));
  const done = tested.filter((t) => { const o = outcomes[key(t)]; return o && o !== "running"; });
  const passed = done.filter((t) => { const o = outcomes[key(t)]; return o && o !== "running" && "ok" in o && o.ok; }).length;
  const known = categories[kind];
  const total = totals[kind] ?? opened.counts[section.count];
  const noun = kind === "live" ? "channels" : kind === "movie" ? "movies" : "shows";
  const pill = (on: boolean) => cn("flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[15px] transition-colors", on ? "bg-white font-semibold text-[#001a57] shadow-lg" : "text-white/85 hover:bg-white/10");

  const programmes = current?.kind === "live" ? onNow(guide[current.item.id], now) : [];
  const title = current ? (current.episode ? `${current.item.name} · S${current.season}E${current.episode.episode}` : playing?.name || current.item.name) : `${section.title} on ${opened.host}`;
  const sub = current
    ? (current.episode ? plainTitle(current.episode) : programmes[0] ? `${programmes[0].title} · ${hour(programmes[0].start)}–${hour(programmes[0].end)}` : current.item.category)
    : `${total >= 0 ? total.toLocaleString() : "…"} ${noun} · choose one to play it`;
  const about = current?.kind === "live" && programmes.length > 0 ? (
    <div className="mt-3 space-y-2" data-testid="epg-now">
      <Progress programme={programmes[0]} now={now} />
      {programmes[0].description && <p className="line-clamp-3 text-sm text-white/70">{programmes[0].description}</p>}
      <ul className="space-y-1 text-sm">
        {programmes.slice(1, 6).map((p) => <li key={p.start} className="flex gap-3"><span className="num shrink-0 text-white/50">{hour(p.start)}</span><span className="truncate text-white/85">{p.title}</span></li>)}
      </ul>
    </div>
  ) : current?.episode?.plot ? <p className="mt-3 line-clamp-4 text-sm text-white/70">{current.episode.plot}</p> : null;

  return (
    <div className={cn("relative flex flex-col overflow-hidden text-white [color-scheme:dark]", full ? "h-[100dvh]" : "rounded-2xl lg:h-[calc(100vh-9rem)] lg:min-h-[680px]")} style={{ background: SKY }} data-testid="stream-guide">
      <div className="h-[3px] shrink-0" style={{ background: SPECTRUM }} />
      <div className="min-h-0 grow lg:grid lg:grid-cols-[76px_260px_minmax(0,1fr)]">
        <nav className="flex items-center gap-1 bg-black/25 p-2 lg:flex-col lg:justify-center lg:gap-2" aria-label="Sections">
          {onExit && <button type="button" title="Back to the admin" aria-label="Back to the admin" onClick={onExit} className="grid h-11 w-11 place-items-center rounded-xl text-white/60 hover:bg-white/10 hover:text-white lg:absolute lg:top-4" data-testid="button-exit-full"><ArrowLeft className="h-5 w-5" /></button>}
          <button type="button" title="Search" aria-label="Search" onClick={() => searchBox.current?.focus()} className="grid h-11 w-11 place-items-center rounded-xl text-white/60 hover:bg-white/10 hover:text-white"><Search className="h-5 w-5" /></button>
          {SECTIONS.map((s) => (
            <button key={s.kind} type="button" aria-pressed={kind === s.kind} onClick={() => browse(s.kind, "")} data-testid={`tab-kind-${s.kind}`}
              className={cn("flex h-14 w-16 flex-col items-center justify-center gap-1 rounded-xl text-[10px] font-medium", kind === s.kind ? "bg-white text-[#001a57] shadow-lg" : "text-white/60 hover:bg-white/10 hover:text-white")}>
              <s.icon className="h-5 w-5" />{s.title}
            </button>
          ))}
          {onFull && <button type="button" title="Open as a full page" aria-label="Open as a full page" onClick={onFull} className="ml-auto grid h-11 w-11 place-items-center rounded-xl text-white/60 hover:bg-white/10 hover:text-white lg:absolute lg:bottom-4 lg:ml-0" data-testid="button-full-page"><Maximize2 className="h-5 w-5" /></button>}
        </nav>

        <aside className="hidden min-h-0 flex-col border-r border-white/10 lg:flex">
          <div className="px-4 pb-2 pt-4">
            <div className="truncate text-[15px] font-semibold">{opened.host}</div>
            <div className="text-xs text-white/55" data-testid={`text-count-${kind}`}>{section.title}{total >= 0 ? ` · ${total.toLocaleString()}` : ""}</div>
          </div>
          <div className="min-h-0 grow space-y-0.5 overflow-y-auto px-2 pb-3">
            <button type="button" className={pill(!category)} onClick={() => browse(kind, "")} data-testid="button-category-all">{section.all}</button>
            {known?.map((c) => (
              <button key={c.name} type="button" className={pill(category === c.name)} onClick={() => browse(kind, c.name)}>
                <span className="truncate">{c.name}</span><span className={cn("num shrink-0 text-xs", category === c.name ? "text-[#001a57]/60" : "text-white/40")}>{c.count.toLocaleString()}</span>
              </button>
            ))}
            {!known && busy && <p className="flex items-center gap-2 px-3 py-2 text-sm text-white/55"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-col p-4">
          <NowShowing playing={playing} waiting={waiting} onStop={() => { setPlaying(null); setCurrent(null); }} onPrev={step(-1)} onNext={step(1)}
            title={title} sub={sub} about={about} outcome={current ? outcomes[key(current)] : undefined} />

          <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2 border-b border-white/15 pb-3">
            <select value={category} onChange={(e) => browse(kind, e.target.value)} aria-label="Category" className="h-9 min-w-0 max-w-full rounded-full border border-white/20 bg-[#001a57] px-3 text-sm text-white lg:hidden" data-testid={`select-category-${kind}`}>
              <option value="">{section.all}</option>
              {known?.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count.toLocaleString()})</option>)}
            </select>
            <div className="mr-auto min-w-0 text-sm">
              {show ? (
                <button type="button" className="inline-flex items-center gap-1 font-semibold text-white hover:underline" onClick={() => setShow(null)} data-testid="button-back-shows"><ChevronLeft className="h-4 w-4" /> {category || section.all}</button>
              ) : <span className="font-semibold text-white">{category || section.all}</span>}
              <span className="text-white/55"> · {show ? show.item.name : random ? `${items.length} picked at random` : `${matched.toLocaleString()} ${asked ? (matched === 1 ? "match" : "matches") : matched === 1 ? noun.slice(0, -1) : noun}`}{done.length > 0 && ` · ${passed} of ${done.length} played`}</span>
            </div>
            <form onSubmit={search} className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/50" />
              <input ref={searchBox} value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder={section.hint} aria-label={section.hint}
                className="h-9 w-52 rounded-full border border-white/20 bg-white/10 pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/45 focus:border-white" data-testid={`input-search-${kind}`} />
            </form>
            <button type="button" className={ghost} disabled={busy} onClick={() => void testRandom()} data-testid={`button-random-${kind}`}><Shuffle className="h-3.5 w-3.5" /> Test 5 at random</button>
            <button type="button" className={ghost} disabled={busy || !tested.length} onClick={() => void testThese(tested)} data-testid={`button-test-all-${kind}`}><FlaskConical className="h-3.5 w-3.5" /> Test all shown</button>
          </div>

          <div className="min-h-[320px] grow overflow-y-auto pt-2 lg:min-h-0">
            {problem && <p className="py-4 text-sm text-[#ff9a8f]" role="alert">{problem}</p>}
            {busy && !items.length && !problem && <p className="flex items-center gap-2 py-4 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Reading the list from the server…</p>}
            {!busy && !items.length && !problem && !show && <p className="py-4 text-sm text-white/60">Nothing found.</p>}

            {show ? (
              <div data-testid="show-page">
                {show.problem && <p className="py-4 text-sm text-[#ff9a8f]" role="alert">{show.problem}</p>}
                {!show.info && !show.problem && <p className="flex items-center gap-2 py-4 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Opening {show.item.name}…</p>}
                {show.info && (
                  <>
                    <div className="flex gap-4">
                      <Picture src={show.info.image || show.item.image} name={show.item.name} className="hidden aspect-[2/3] w-28 shrink-0 rounded-lg sm:block" />
                      <div className="min-w-0">
                        <h3 className="text-xl font-semibold">{show.info.name}</h3>
                        <p className="mt-1 flex flex-wrap items-center gap-x-3 text-sm text-white/65">
                          {show.info.year && <span>{show.info.year}</span>}{show.info.genre && <span>{show.info.genre}</span>}
                          {show.info.rating && Number(show.info.rating) > 0 && <span className="inline-flex items-center gap-1"><Star className="h-3.5 w-3.5 fill-[#ffb800] text-[#ffb800]" />{show.info.rating}</span>}
                          <span>{show.info.seasons.length} {show.info.seasons.length === 1 ? "season" : "seasons"}</span>
                        </p>
                        {show.info.plot && <p className="mt-2 line-clamp-3 max-w-3xl text-sm text-white/75">{show.info.plot}</p>}
                      </div>
                    </div>
                    <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Seasons">
                      {show.info.seasons.map((s) => (
                        <button key={s.season} type="button" role="tab" aria-selected={s.season === show.season} onClick={() => setShow({ ...show, season: s.season })} data-testid={`tab-season-${s.season}`}
                          className={cn("rounded-full px-4 py-1.5 text-sm font-medium", s.season === show.season ? "bg-white text-[#001a57] shadow-lg" : "bg-white/10 text-white/85 hover:bg-white/20")}>
                          Season {s.season} <span className={s.season === show.season ? "text-[#001a57]/55" : "text-white/45"}>· {s.episodes.length}</span>
                        </button>
                      ))}
                    </div>
                    <ul className="mt-3 space-y-1">
                      {shown.map((target) => {
                        const episode = target.episode!;
                        const on = current?.episode?.id === episode.id;
                        const outcome = outcomes[key(target)];
                        return (
                          <li key={episode.id} className={cn("group flex items-center gap-1 rounded-xl", on ? "bg-white/20" : "hover:bg-white/10")}>
                            <button type="button" disabled={waiting} onClick={() => void watch(target)} className="flex min-w-0 grow items-center gap-3 p-2 text-left" data-testid={`button-play-episode-${episode.id}`}>
                              <Picture src={episode.image} name={`E ${episode.episode}`} className="aspect-video w-28 shrink-0 rounded-md" />
                              <span className="min-w-0 grow">
                                <span className="block truncate text-[15px] font-medium">{episode.episode}. {plainTitle(episode)}</span>
                                {episode.plot && <span className="line-clamp-2 text-xs text-white/60">{episode.plot}</span>}
                                <Verdict outcome={outcome} />
                              </span>
                              {on && <Play className="h-4 w-4 shrink-0 fill-white" />}
                            </button>
                            <button type="button" onClick={() => void test(target)} disabled={busy || outcome === "running"} title="Test without playing" className={cn(ghost, "mr-2 shrink-0 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100")}>Test</button>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </div>
            ) : kind === "live" ? (
              <ul>
                {items.map((item, index) => {
                  const target = { kind, item };
                  const on = current?.kind === "live" && current.item.id === item.id;
                  const outcome = outcomes[key(target)];
                  const what = onNow(guide[item.id], now);
                  return (
                    <li key={item.id} className={cn("group flex items-center gap-1 rounded-xl", on ? "bg-white/20" : "hover:bg-white/10")}>
                      <button type="button" onClick={() => void watch(target)} disabled={waiting} className="flex min-w-0 grow items-center gap-3 px-2 py-2 text-left" data-testid={`button-play-live-${item.id}`}>
                        <span className="num w-9 shrink-0 text-right text-sm text-white/55">{index + 1}</span>
                        <Picture src={item.image} name={item.name} contain className="h-10 w-16 shrink-0 rounded-md" />
                        <span className="w-[32%] min-w-0 shrink-0">
                          <span className="block truncate text-[15px] font-medium">{item.name}</span>
                          {item.category && !category && <span className="block truncate text-[11px] uppercase tracking-wide text-white/45">{item.category}</span>}
                        </span>
                        <span className="hidden min-w-0 grow md:block" data-testid={what[0] ? "epg-row" : undefined}>
                          {what[0] ? (
                            <>
                              <span className="flex items-baseline gap-2"><span className="truncate text-sm text-white/90">{what[0].title}</span><span className="num shrink-0 text-[11px] text-white/45">{hour(what[0].start)}–{hour(what[0].end)}</span></span>
                              <Progress programme={what[0]} now={now} className="mt-1 max-w-[220px]" />
                              {what[1] && <span className="mt-0.5 block truncate text-[11px] text-white/45">Next · {hour(what[1].start)} {what[1].title}</span>}
                            </>
                          ) : null}
                        </span>
                        {on && <Play className="h-4 w-4 shrink-0 fill-white" />}
                        <span className="hidden max-w-[24%] shrink-0 truncate sm:block"><Verdict outcome={outcome} /></span>
                      </button>
                      <button type="button" onClick={() => void test(target)} disabled={busy || outcome === "running"} title="Test without playing"
                        className={cn(ghost, "mr-2 shrink-0 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100")} data-testid={`button-test-live-${item.id}`}>Test</button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-x-3 gap-y-4" data-testid="poster-wall">
                {items.map((item) => {
                  const target = { kind, item };
                  const on = current?.kind === kind && current.item.id === item.id;
                  const outcome = outcomes[key(target)];
                  return (
                    <li key={item.id} className="group relative">
                      <button type="button" disabled={waiting} onClick={() => (kind === "series" ? void openShow(item) : void watch(target))} className="block w-full text-left" data-testid={`button-play-${kind}-${item.id}`}>
                        <span className={cn("relative block overflow-hidden rounded-xl ring-2 transition-transform group-hover:scale-[1.03]", on ? "ring-white" : "ring-transparent group-hover:ring-white/70")}>
                          <Picture src={item.image} name={item.name} className="aspect-[2/3] w-full" />
                          <span className="absolute inset-0 grid place-items-center bg-black/35 opacity-0 transition-opacity group-hover:opacity-100"><span className="grid h-11 w-11 place-items-center rounded-full bg-white text-[#001a57]"><Play className="h-5 w-5 fill-current" /></span></span>
                          {outcome && <span className="absolute left-1.5 top-1.5"><Verdict outcome={outcome} dot /></span>}
                        </span>
                        <span className="mt-1.5 line-clamp-2 text-[13px] font-medium leading-tight text-white/90">{item.name}</span>
                      </button>
                      <button type="button" onClick={() => void test(target)} disabled={busy || outcome === "running"} title="Test without playing"
                        className="absolute right-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-full bg-black/65 text-white opacity-0 hover:bg-black focus:opacity-100 group-hover:opacity-100" data-testid={`button-test-${kind}-${item.id}`}><FlaskConical className="h-3.5 w-3.5" /></button>
                    </li>
                  );
                })}
              </ul>
            )}
            {!show && !random && items.length > 0 && items.length < matched && (
              <button type="button" className={cn(ghost, "my-4")} disabled={busy} onClick={() => void fetchItems(kind, category, asked, true)} data-testid="button-more">
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Show {Math.min(PAGE, matched - items.length)} more
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
