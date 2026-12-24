import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  useListStreamTest, useProbeStreamTest, usePlayStreamTest, useGetStreamTestSeries, useGetStreamTestEpg, useGetStreamTestMovie, useGetStreamTestShelves,
  type StreamTestSource, type StreamTestOpened, type StreamTestItem, type StreamTestResult, type StreamTestListInputKind, type StreamTestCategory,
  type StreamTestSeries, type StreamTestTitle, type StreamTestEpisode, type StreamTestProgramme, type StreamTestShelf,
} from "@workspace/api-client-react";
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Copy, Download, FlaskConical, Info, Loader2, Maximize2, Play, ListFilter, PanelLeftClose, Search, Square, Star, X } from "lucide-react";
import { StreamScreen, browserTrouble, saveForVlc, type NowPlaying } from "@/components/admin/stream-player";
import { cn } from "@/lib/utils";
import { errorMessage } from "@/lib/format";

type Kind = StreamTestListInputKind;
type Vod = "movie" | "series";
export type Outcome = StreamTestResult | { failed: string } | "running";
type Current = { kind: Kind; item: StreamTestItem; episode?: StreamTestEpisode; season?: string };
type Detail = { kind: Vod; item: StreamTestItem; info: StreamTestTitle | StreamTestSeries | null; season: string; problem?: string };

const SECTIONS: { kind: Kind; title: string; all: string; count: "live" | "movies" | "series"; hint: string }[] = [
  { kind: "live", title: "TV Guide", all: "All channels", count: "live", hint: "Search channels" },
  { kind: "movie", title: "Movies", all: "Home", count: "movies", hint: "Search movies" },
  { kind: "series", title: "TV Shows", all: "Home", count: "series", hint: "Search shows" },
];
const PAGE = 50;
const SLOT = 1800;      // the guide is ruled in half hours
const SLOTS = 4;        // and shows two hours at a time
// Live TV wears a deep-blue television look; films and shows sit on near-black, like a streaming service.
export const SKY = "linear-gradient(165deg,#000a2e 0%,#001a57 45%,#0036a3 100%)";
const CINEMA = "#141414";
export const SPECTRUM = "linear-gradient(90deg,#ff9e00,#ff0d55,#9d00d9,#0072ff)";
const ghost = "inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/5 px-3 py-1.5 text-xs font-medium text-white/90 hover:bg-white/15 disabled:opacity-40";
const hour = (unix: number) => {
  const when = new Date(unix * 1000);
  return `${when.getHours() % 12 || 12}.${String(when.getMinutes()).padStart(2, "0")}${when.getHours() >= 12 ? "pm" : "am"}`;
};
const seasons = (info: Detail["info"]) => (info && "seasons" in info ? info.seasons : []);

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

/** The two ways to watch a stream outside this page. */
function Elsewhere({ playing }: { playing: NowPlaying }) {
  const [copied, setCopied] = useState(false);
  const copy = () => void navigator.clipboard.writeText(playing.link).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1800); }).catch(() => undefined);
  return (
    <>
      <button type="button" className={ghost} onClick={() => saveForVlc(playing)} data-testid="button-open-vlc"><Download className="h-3.5 w-3.5" /> Open in VLC</button>
      <button type="button" className={ghost} onClick={copy} data-testid="button-copy-stream-link">{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />} Copy link</button>
    </>
  );
}

/** The screen with what is on it beside it: name, test result, the guide or the blurb, and the ways to watch it elsewhere. */
export function NowShowing({ playing, waiting, title, sub, outcome, onStop, onPrev, onNext, children, about, idle, compact }: {
  playing: NowPlaying | null; waiting: boolean; title: string; sub?: string; outcome?: Outcome; onStop: () => void; onPrev?: () => void; onNext?: () => void;
  children?: ReactNode; about?: ReactNode; idle?: ReactNode; compact?: boolean; // compact: a small screen above the guide, with only what is on
}) {
  const notes = playing ? browserTrouble(playing) : [];
  return (
    <div className={cn("grid shrink-0 gap-4", compact ? "md:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]" : "md:grid-cols-[minmax(0,11fr)_minmax(0,9fr)]")}>
      <StreamScreen playing={playing} waiting={waiting} title={title} sub={sub} onPrev={onPrev} onNext={onNext} idle={idle} />
      <div className={cn("min-h-0 min-w-0 md:overflow-y-auto", compact ? "md:max-h-[13.5rem]" : "md:max-h-[42vh]")}>
        <h2 className="line-clamp-2 text-2xl font-semibold leading-tight tracking-tight text-white" data-testid="text-player-title">{title}</h2>
        {sub && <p className="mt-1 truncate text-sm text-white/65">{sub}</p>}
        {(!compact || outcome === "running" || (outcome && ("failed" in outcome || !outcome.ok))) && <div className="mt-2"><Verdict outcome={outcome} full /></div>}
        {about}
        {notes.length > 0 && <ul className="mt-2 space-y-1 text-xs text-white/55">{notes.map((note) => <li key={note}>{note}</li>)}</ul>}
        {!compact && <div className="mt-3 flex flex-wrap gap-2">
          {children}
          {playing && <Elsewhere playing={playing} />}
          {(playing || outcome) && <button type="button" className={ghost} onClick={onStop} data-testid="button-stop-stream"><Square className="h-3.5 w-3.5" /> {playing ? "Stop" : "Close"}</button>}
        </div>}
        {playing && !compact && <p className="mt-3 text-xs text-white/45">Playing here uses one connection on the line until you stop it. Keys: space, ← →, ↑ ↓, M, F, N, P.</p>}
      </div>
    </div>
  );
}

/** One poster: click to open it, with a small button to test it without watching. */
function Poster({ item, on, outcome, onOpen, onTest, disabled, testId, className }: {
  item: StreamTestItem; on?: boolean; outcome?: Outcome; onOpen: () => void; onTest: () => void; disabled?: boolean; testId: string; className?: string;
}) {
  return (
    <li className={cn("group relative", className)}>
      <button type="button" disabled={disabled} onClick={onOpen} className="block w-full text-left" data-testid={testId}>
        <span className={cn("relative block overflow-hidden rounded-md ring-2 transition-transform duration-200 group-hover:z-10 group-hover:scale-[1.06]", on ? "ring-white" : "ring-transparent group-hover:ring-white/80")}>
          <Picture src={item.image} name={item.name} className="aspect-[2/3] w-full" />
          <span className="absolute inset-0 grid place-items-center bg-black/40 opacity-0 transition-opacity group-hover:opacity-100"><span className="grid h-11 w-11 place-items-center rounded-full bg-white text-black"><Play className="h-5 w-5 fill-current" /></span></span>
          {outcome && <span className="absolute left-1.5 top-1.5"><Verdict outcome={outcome} dot /></span>}
        </span>
        <span className="mt-1.5 line-clamp-2 text-[13px] font-medium leading-tight text-white/85">{item.name}</span>
      </button>
      <button type="button" onClick={onTest} disabled={outcome === "running"} title="Test without playing"
        className="absolute right-1.5 top-1.5 z-10 grid h-7 w-7 place-items-center rounded-full bg-black/70 text-white opacity-0 hover:bg-black focus:opacity-100 group-hover:opacity-100"><FlaskConical className="h-3.5 w-3.5" /></button>
    </li>
  );
}

/** One category as a row of posters that slides sideways. */
function Shelf({ shelf, children, onAll }: { shelf: StreamTestShelf; children: ReactNode; onAll?: () => void }) {
  const row = useRef<HTMLUListElement>(null);
  const slide = (by: number) => row.current?.scrollBy({ left: by * row.current.clientWidth * 0.85, behavior: "smooth" });
  const arrow = "absolute top-0 z-20 hidden h-[calc(100%-2.6rem)] w-10 place-items-center bg-black/60 text-white opacity-0 transition-opacity hover:bg-black/80 group-hover/shelf:opacity-100 md:grid";
  return (
    <section className="mt-6" data-testid="shelf">
      <button type="button" onClick={onAll} disabled={!onAll} className="group/title mb-2 flex items-baseline gap-2 text-left">
        <h3 className="text-lg font-semibold text-white">{shelf.name || "All titles"}</h3>
        <span className="text-xs text-white/45 group-hover/title:text-white">{shelf.count.toLocaleString()} · see all ›</span>
      </button>
      <div className="group/shelf relative">
        <button type="button" aria-label="Earlier titles" className={cn(arrow, "left-0 rounded-l-md")} onClick={() => slide(-1)}><ChevronLeft className="h-6 w-6" /></button>
        <ul ref={row} className="flex gap-2 overflow-x-auto scroll-smooth px-0.5 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">{children}</ul>
        <button type="button" aria-label="More titles" className={cn(arrow, "right-0 rounded-r-md")} onClick={() => slide(1)}><ChevronRight className="h-6 w-6" /></button>
      </div>
    </section>
  );
}

/** The line laid out like a TV service: a programme guide under a small screen for live channels; rows of posters, title pages and a full-size screen for films and shows. */
export function StreamGuide({ source, opened, full, onFull, onExit }: { source: StreamTestSource; opened: StreamTestOpened; full?: boolean; onFull?: () => void; onExit?: () => void }) {
  const list = useListStreamTest();
  const probe = useProbeStreamTest();
  const player = usePlayStreamTest();
  const seriesInfo = useGetStreamTestSeries();
  const movieInfo = useGetStreamTestMovie();
  const shelfList = useGetStreamTestShelves();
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
  const [shift, setShift] = useState(0);
  const [shelves, setShelves] = useState<Partial<Record<Vod, { total: number; rows: StreamTestShelf[]; loading: boolean }>>>({});
  const [hero, setHero] = useState<Partial<Record<Vod, { item: StreamTestItem; about: StreamTestTitle | StreamTestSeries | null }>>>({});
  const [detail, setDetail] = useState<Detail | null>(null);
  const [queue, setQueue] = useState<Current[]>([]);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [drawer, setDrawer] = useState(() => { try { return window.localStorage.getItem("stream-guide-groups") === "1"; } catch { return false; } });
  const [sift, setSift] = useState("");
  const latest = useRef(0);
  const section = SECTIONS.find((s) => s.kind === kind)!;
  const rich = opened.mode === "xtream"; // a plain playlist file has no guide, artwork details or seasons
  const where = opened.host || "your line";
  const key = (target: { kind: Kind; item: StreamTestItem; episode?: StreamTestEpisode }) => (target.episode ? `episode:${target.episode.id}` : `${target.kind}:${target.item.id}`);

  useEffect(() => { const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000); return () => window.clearInterval(timer); }, []);

  // What is on over the next few hours, asked for a screenful of channels at a time; a channel with no guide simply shows none.
  const fetchGuide = async (ids: string[]) => {
    if (!rich || !ids.length) return;
    try {
      const found = await epg.mutateAsync({ data: { ...source, ids } });
      setGuide((old) => { const next = { ...old }; for (const g of found.guides) if (g.programmes.length >= (next[g.id]?.length ?? 0)) next[g.id] = g.programmes; return next; });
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
  // The front page of films or shows: a few categories at a time, each with its first titles, and one title up in lights.
  const fetchShelves = async (of: Vod) => {
    const have = shelves[of];
    if (have?.loading || (have && have.rows.length >= have.total)) return;
    setShelves((old) => ({ ...old, [of]: { total: have?.total ?? 0, rows: have?.rows ?? [], loading: true } }));
    try {
      const found = await shelfList.mutateAsync({ data: { ...source, kind: of, offset: have?.rows.length ?? 0, limit: 6 } });
      const rows = [...(have?.rows ?? []), ...found.shelves];
      setShelves((old) => ({ ...old, [of]: { total: Math.max(found.total, rows.length), rows, loading: false } }));
      const lead = rows.flatMap((shelf) => shelf.items).find((item) => item.image);
      if (!have && lead) {
        setHero((old) => ({ ...old, [of]: { item: lead, about: null } }));
        if (rich) {
          const about = await (of === "movie" ? movieInfo : seriesInfo).mutateAsync({ data: { ...source, id: lead.id } }).catch(() => null);
          if (about) setHero((old) => ({ ...old, [of]: { item: lead, about } }));
        }
      }
    } catch (e) {
      setProblem(errorMessage(e));
      setShelves((old) => ({ ...old, [of]: { total: have?.rows.length ?? 0, rows: have?.rows ?? [], loading: false } }));
    }
  };
  useEffect(() => { void fetchItems("live", "", ""); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const browse = (of: Kind, within: string, q = "") => {
    if (of !== "live" && current?.kind === "live") stop(); // films and shows have no screen in the corner to keep a channel on
    setKind(of); setCategory(within); setTyped(q); setAsked(q); setItems([]); setDetail(null); setRandom(false); setProblem(""); setShift(0);
    if (of !== "live" && !within && !q) {  // the front page; the list call still runs once, quietly, for the categories and totals
      latest.current += 1; setBusy(false);
      void fetchShelves(of);
      if (!categories[of]) void list.mutateAsync({ data: { ...source, kind: of, limit: 1 } }).then((found) => {
        setCategories((old) => ({ ...old, [of]: found.categories })); setTotals((old) => ({ ...old, [of]: found.total }));
      }).catch(() => undefined);
      return;
    }
    void fetchItems(of, within, q);
  };
  const search = (e: FormEvent) => { e.preventDefault(); browse(kind, category, typed.trim().slice(0, 80)); };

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
  const watch = async (target: Current, among: Current[] = []) => {
    setCurrent(target); setPlaying(null); setWaiting(true); setQueue(among);
    if (target.kind === "live") setDetail(null); // a film or episode plays over its page, which is still there on the way back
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
  // A film or show opens onto its own page first: what it is about, then Play, or its seasons and episodes.
  const open = async (of: Vod, item: StreamTestItem) => {
    if (!rich) { void watch({ kind: of, item }); return; }  // a playlist file has nothing more to say about a title
    setDetail({ kind: of, item, info: null, season: "" });
    try {
      const info = await (of === "movie" ? movieInfo : seriesInfo).mutateAsync({ data: { ...source, id: item.id } });
      setDetail({ kind: of, item, info, season: seasons(info)[0]?.season ?? "" });
    } catch (e) {
      setDetail({ kind: of, item, info: null, season: "", problem: errorMessage(e) });
    }
  };
  // Tests run one after another: each one uses a connection on the line for a few seconds.
  const testThese = async (these: Current[]) => { setBusy(true); try { for (const target of these) await test(target); } finally { setBusy(false); } };

  const season = seasons(detail?.info ?? null).find((s) => s.season === detail?.season);
  const episodes: Current[] = detail && season ? season.episodes.map((episode) => ({ kind: "series" as Kind, item: detail.item, episode, season: season.season })) : [];
  const listed: Current[] = items.map((item) => ({ kind, item }));
  const home = kind !== "live" && !category && !asked && !random;
  const board = kind !== "live" ? shelves[kind] : undefined;
  // Previous and next walk the list the current title came from: its season, or the channels on screen.
  const at = current ? queue.findIndex((t) => key(t) === key(current)) : -1;
  const step = (by: number) => (at >= 0 && queue[at + by] ? () => void watch(queue[at + by], queue) : undefined);

  const tested = detail ? episodes : listed;
  const done = tested.filter((t) => { const o = outcomes[key(t)]; return o && o !== "running"; });
  const passed = done.filter((t) => { const o = outcomes[key(t)]; return o && o !== "running" && "ok" in o && o.ok; }).length;
  const known = categories[kind];
  const total = totals[kind] ?? opened.counts[section.count];
  const noun = kind === "live" ? "channels" : kind === "movie" ? "movies" : "shows";
  const live = kind === "live";
  const chip = (on: boolean) => cn("shrink-0 whitespace-nowrap rounded-full border px-4 py-1.5 text-sm font-semibold transition-colors",
    on ? "border-white bg-white text-[#001a57] shadow-lg" : "border-white/45 bg-[#0a2f8f] text-white hover:border-white hover:bg-[#1546c4]");
  const group = (on: boolean) => cn("flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm", on ? "bg-white font-semibold text-[#001a57]" : "font-medium text-white/90 hover:bg-white/15");
  const shown = known?.filter((c) => c.name.toLowerCase().includes(sift.trim().toLowerCase()));
  const toggleDrawer = () => setDrawer((open) => { try { window.localStorage.setItem("stream-guide-groups", open ? "0" : "1"); } catch { /* private browsing */ } return !open; });
  const choose = (name: string) => { browse(kind, name); if (window.innerWidth < 1024) setDrawer(false); };
  const stop = () => { setPlaying(null); setCurrent(null); setQueue([]); };

  const programmes = current?.kind === "live" ? onNow(guide[current.item.id], now) : [];
  const title = current ? (current.episode ? `${current.item.name} · S${current.season}E${current.episode.episode}` : playing?.name || current.item.name) : `${section.title} on ${where}`;
  const sub = current
    ? (current.episode ? plainTitle(current.episode) : programmes[0] ? `${programmes[0].title} · ${hour(programmes[0].start)}–${hour(programmes[0].end)}` : current.item.category)
    : `${total >= 0 ? total.toLocaleString() : "…"} ${noun} · choose one to play it`;
  const about = current?.kind === "live" && programmes.length > 0 ? (
    <div className="mt-3 space-y-2" data-testid="epg-now">
      <Progress programme={programmes[0]} now={now} />
      {programmes[0].description && <p className="line-clamp-2 text-sm text-white/70">{programmes[0].description}</p>}
      <ul className="space-y-1 text-sm">
        {programmes.slice(1, 4).map((p) => <li key={p.start} className="flex gap-3"><span className="num w-16 shrink-0 text-white/50">{hour(p.start)}</span><span className="truncate text-white/85">{p.title}</span></li>)}
      </ul>
    </div>
  ) : current?.episode?.plot ? <p className="mt-3 line-clamp-4 text-sm text-white/70">{current.episode.plot}</p> : null;

  // The guide's two hours, ruled in half hours from the last one to strike.
  const from = Math.floor(now / SLOT) * SLOT + shift * SLOT;
  const span = SLOT * SLOTS;
  const lead = home ? hero[kind as Vod] : undefined;

  return (
    <div className={cn("relative flex flex-col overflow-hidden text-white transition-[background] [color-scheme:dark]", full ? "h-[100dvh]" : "rounded-2xl lg:h-[calc(100vh-9rem)] lg:min-h-[680px]")}
      style={{ background: live ? SKY : CINEMA }} data-testid="stream-guide">
      <div className="h-[3px] shrink-0" style={{ background: SPECTRUM }} />
      <header className={cn("flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 px-4 py-2", live ? "bg-black/20" : "bg-gradient-to-b from-black/70 to-transparent")}>
        {onExit && <button type="button" title="Back to the admin" aria-label="Back to the admin" onClick={onExit} className="grid h-9 w-9 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white" data-testid="button-exit-full"><ArrowLeft className="h-5 w-5" /></button>}
        <nav className="flex items-center gap-1" aria-label="Sections">
          {SECTIONS.map((s) => (
            <button key={s.kind} type="button" aria-pressed={kind === s.kind} onClick={() => browse(s.kind, "")} data-testid={`tab-kind-${s.kind}`}
              className={cn("relative px-3 py-2 text-[15px] transition-colors", kind === s.kind ? "font-bold text-white" : "font-medium text-white/65 hover:text-white")}>
              {s.title}
              {kind === s.kind && live && <span className="absolute inset-x-3 -bottom-0.5 h-[3px] rounded-full" style={{ background: SPECTRUM }} />}
            </button>
          ))}
        </nav>
        {!live && (
          <select value={category} onChange={(e) => browse(kind, e.target.value)} aria-label="Genres" className="ml-2 h-8 min-w-0 max-w-[14rem] border border-white/60 bg-black px-2 text-sm text-white" data-testid={`select-category-${kind}`}>
            <option value="">Genres</option>
            {known?.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count.toLocaleString()})</option>)}
          </select>
        )}
        <form onSubmit={search} className="relative ml-auto">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/50" />
          <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder={section.hint} aria-label={section.hint}
            className={cn("h-9 w-44 border bg-black/30 pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/45 focus:border-white sm:w-56", live ? "rounded-full border-white/25" : "border-white/40")} data-testid={`input-search-${kind}`} />
        </form>
        {onFull && <button type="button" title="Open as a full page" aria-label="Open as a full page" onClick={onFull} className="grid h-9 w-9 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white" data-testid="button-full-page"><Maximize2 className="h-5 w-5" /></button>}
      </header>

      <div className="flex min-h-0 grow">
      {live && (
        <aside className={cn("shrink-0 overflow-hidden transition-[width] duration-200 max-lg:absolute max-lg:inset-y-0 max-lg:left-0 max-lg:z-20 max-lg:bg-[#000a2e] max-lg:shadow-2xl", drawer ? "w-64 border-r border-white/15" : "w-0")}
          aria-label="Channel groups" aria-hidden={!drawer} data-testid="groups-drawer">
          <div className="flex h-full w-64 flex-col bg-black/25">
            <div className="flex shrink-0 items-center gap-2 px-3 pb-2 pt-3">
              <span className="grow text-sm font-bold uppercase tracking-wide text-white/80">Groups</span>
              <button type="button" onClick={toggleDrawer} tabIndex={drawer ? 0 : -1} title="Hide groups" aria-label="Hide groups" className="grid h-8 w-8 place-items-center rounded-full text-white/70 hover:bg-white/15 hover:text-white" data-testid="button-hide-groups"><PanelLeftClose className="h-4 w-4" /></button>
            </div>
            <input value={sift} onChange={(e) => setSift(e.target.value)} tabIndex={drawer ? 0 : -1} placeholder="Find a group" aria-label="Find a group" maxLength={60}
              className="mx-3 mb-2 h-8 shrink-0 rounded-md border border-white/25 bg-black/30 px-2.5 text-sm text-white outline-none placeholder:text-white/45 focus:border-white" />
            <div className="min-h-0 grow space-y-0.5 overflow-y-auto px-2 pb-3">
              {!sift.trim() && <button type="button" tabIndex={drawer ? 0 : -1} className={group(!category)} onClick={() => choose("")}>{section.all}</button>}
              {shown?.map((c) => (
                <button key={c.name} type="button" tabIndex={drawer ? 0 : -1} className={group(category === c.name)} onClick={() => choose(c.name)}>
                  <span className="truncate">{c.name}</span><span className={cn("num shrink-0 text-xs font-normal", category === c.name ? "opacity-60" : "text-white/45")}>{c.count.toLocaleString()}</span>
                </button>
              ))}
              {shown?.length === 0 && <p className="px-3 py-2 text-sm text-white/55">No group by that name.</p>}
            </div>
          </div>
        </aside>
      )}
      <div className="flex min-h-0 min-w-0 grow flex-col px-4 pb-4 pt-2">
          {live && (
            <NowShowing compact playing={playing} waiting={waiting} onStop={stop} onPrev={step(-1)} onNext={step(1)}
              title={title} sub={sub} about={about} outcome={current ? outcomes[key(current)] : undefined} />
          )}

          {live && (
            <div className="mt-3 flex shrink-0 gap-2 overflow-x-auto pb-1.5 [scrollbar-width:thin]" role="tablist" aria-label="Channel categories" data-testid="category-chips">
              {!drawer && <button type="button" onClick={toggleDrawer} className="sticky left-0 z-[1] inline-flex shrink-0 items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-bold text-white shadow-lg" style={{ background: SPECTRUM }} data-testid="button-show-groups"><ListFilter className="h-4 w-4" /> Groups</button>}
              <button type="button" role="tab" aria-selected={!category} className={chip(!category)} onClick={() => browse(kind, "")} data-testid="button-category-all">{section.all}</button>
              {known?.map((c) => <button key={c.name} type="button" role="tab" aria-selected={category === c.name} className={chip(category === c.name)} onClick={() => browse(kind, c.name)}>{c.name}</button>)}
            </div>
          )}

          <div className={cn("flex shrink-0 flex-wrap items-center gap-2 pb-2", live ? "mt-2 border-b border-white/15" : "mt-1")}>
            <div className="mr-auto min-w-0 text-sm">
              {!home && !live ? (
                <button type="button" className="inline-flex items-center gap-1 text-lg font-bold text-white hover:underline" onClick={() => browse(kind, "")} data-testid="button-back-home"><ChevronLeft className="h-5 w-5" /> {category || (asked ? `Search: ${asked}` : "Picked at random")}</button>
              ) : <span className="font-semibold text-white" data-testid={`text-count-${kind}`}>{live ? category || section.all : `${total >= 0 ? total.toLocaleString() : "…"} ${noun}`}</span>}
              <span className="text-white/55"> · {home ? `${(board?.total ?? 0).toLocaleString()} categories` : random ? `${items.length} picked at random` : `${matched.toLocaleString()} ${asked ? (matched === 1 ? "match" : "matches") : matched === 1 ? noun.slice(0, -1) : noun}`}{done.length > 0 && ` · ${passed} of ${done.length} played`}</span>
            </div>
          </div>
          <div className="min-h-[320px] grow overflow-y-auto overflow-x-hidden pt-2 lg:min-h-0">
            {problem && <p className="py-4 text-sm text-[#ff9a8f]" role="alert">{problem}</p>}
            {busy && !items.length && !problem && <p className="flex items-center gap-2 py-4 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Reading the list from the server…</p>}
            {!busy && !home && !items.length && !problem && <p className="py-4 text-sm text-white/60">Nothing found.</p>}

            {live ? (
              <div data-testid="tv-guide">
                {items.length > 0 && (
                  <div className="sticky top-0 z-10 flex items-center gap-1 bg-[#001a57]/95 py-1.5 text-xs backdrop-blur">
                    <div className="flex w-[19rem] shrink-0 items-center gap-2 pl-2 font-semibold text-white/90">
                      {shift === 0 ? "Today · on now" : "Today"}
                      <span className="ml-auto flex gap-1 pr-1">
                        <button type="button" aria-label="Earlier" disabled={shift <= 0} onClick={() => setShift(shift - 1)} className="grid h-6 w-6 place-items-center rounded-full bg-white/10 hover:bg-white/25 disabled:opacity-30"><ChevronLeft className="h-4 w-4" /></button>
                        <button type="button" aria-label="Later" disabled={shift >= 8} onClick={() => setShift(shift + 1)} className="grid h-6 w-6 place-items-center rounded-full bg-white/10 hover:bg-white/25 disabled:opacity-30" data-testid="button-guide-later"><ChevronRight className="h-4 w-4" /></button>
                      </span>
                    </div>
                    <div className="hidden grow md:grid" style={{ gridTemplateColumns: `repeat(${SLOTS}, minmax(0, 1fr))` }}>
                      {Array.from({ length: SLOTS }, (_, slot) => <span key={slot} className="num border-l border-white/20 pl-2 text-white/75">{hour(from + slot * SLOT)}</span>)}
                    </div>
                  </div>
                )}
                <ul className="space-y-1">
                  {listed.map((target, index) => {
                    const item = target.item;
                    const on = current?.kind === "live" && current.item.id === item.id;
                    const outcome = outcomes[key(target)];
                    const what = onNow(guide[item.id], now);
                    const cells = (guide[item.id] ?? []).filter((p) => p.end > from && p.start < from + span);
                    return (
                      <li key={item.id} className="group flex h-14 items-stretch gap-1">
                        <button type="button" onClick={() => void watch(target, listed)} disabled={waiting} data-testid={`button-play-live-${item.id}`}
                          className={cn("flex w-full shrink-0 items-center gap-2 rounded-md px-2 text-left md:w-[19rem]", on ? "bg-white text-[#001a57]" : "bg-white/10 hover:bg-white/20")}>
                          <span className={cn("num w-8 shrink-0 text-right text-sm", on ? "text-[#001a57]/70" : "text-white/55")}>{String(index + 1).padStart(3, "0")}</span>
                          <Picture src={item.image} name={item.name} contain className="h-9 w-14 shrink-0 rounded" />
                          <span className="min-w-0 grow">
                            <span className="line-clamp-2 text-sm font-semibold leading-tight" title={item.name}>{item.name}</span>
                            <span className={cn("block truncate text-[11px] md:hidden", on ? "text-[#001a57]/70" : "text-white/55")}>{what[0]?.title}</span>
                          </span>
                          {outcome && outcome !== "running" && ("failed" in outcome || !outcome.ok) && <span className="hidden shrink-0 md:block"><Verdict outcome={outcome} dot /></span>}
                          {on && <Play className="h-3.5 w-3.5 shrink-0 fill-current" />}
                        </button>
                        <div className="relative hidden min-w-0 grow md:block">
                          {cells.length === 0 && <div className="absolute inset-0 flex items-center rounded-md bg-white/5 px-3 text-xs text-white/35">{guide[item.id] ? "No programme information" : ""}</div>}
                          {cells.map((p) => {
                            const left = Math.max(0, (p.start - from) / span) * 100;
                            const width = Math.min(100, ((Math.min(p.end, from + span) - from) / span) * 100) - left;
                            const airing = p.start <= now && now < p.end;
                            return (
                              <button key={p.start} type="button" onClick={() => void watch(target, listed)} disabled={waiting} title={`${p.title} · ${hour(p.start)}–${hour(p.end)}${p.description ? `\n${p.description}` : ""}`}
                                style={{ left: `${left}%`, width: `calc(${width}% - 4px)` }} data-testid={airing ? "epg-row" : undefined}
                                className={cn("absolute inset-y-0 overflow-hidden rounded-md px-3 text-left transition-colors", on && airing ? "bg-white text-[#001a57]" : airing ? "bg-white/25 hover:bg-white/35" : "bg-white/10 hover:bg-white/20")}>
                                <span className="block truncate text-sm font-medium">{p.title}</span>
                                <span className={cn("num block truncate text-[11px]", on && airing ? "text-[#001a57]/65" : "text-white/50")}>{hour(p.start)}–{hour(p.end)}</span>
                              </button>
                            );
                          })}
                          {now > from && now < from + span && <span className="pointer-events-none absolute inset-y-0 z-[1] w-0.5 bg-[#ff0d55]" style={{ left: `${((now - from) / span) * 100}%` }} />}
                        </div>
                        <button type="button" onClick={() => void test(target)} disabled={busy || outcome === "running"} title="Test without playing"
                          className={cn(ghost, "shrink-0 self-center lg:w-0 lg:overflow-hidden lg:border-0 lg:px-0 lg:opacity-0 lg:focus:w-auto lg:focus:border lg:focus:px-3 lg:focus:opacity-100 lg:group-hover:w-auto lg:group-hover:border lg:group-hover:px-3 lg:group-hover:opacity-100")} data-testid={`button-test-live-${item.id}`}>Test</button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : home ? (
              <div data-testid="vod-home">
                {lead && (
                  <div className="relative flex min-h-[300px] items-end overflow-hidden rounded-xl bg-black" data-testid="hero">
                    <Picture src={lead.about?.backdrop || lead.item.image} name={lead.item.name} className={cn("absolute inset-0 h-full w-full", !lead.about?.backdrop && "scale-110 opacity-60 blur-2xl")} />
                    <div className="absolute inset-0 bg-gradient-to-r from-black via-black/60 to-transparent" />
                    <div className="absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-[#141414] to-transparent" />
                    <div className="relative flex max-w-2xl items-end gap-5 p-6">
                      {!lead.about?.backdrop && <Picture src={lead.item.image} name={lead.item.name} className="hidden aspect-[2/3] w-32 shrink-0 rounded-md shadow-2xl sm:block" />}
                      <div className="min-w-0">
                        <h3 className="text-3xl font-bold leading-tight tracking-tight drop-shadow-lg md:text-4xl">{lead.item.name}</h3>
                        <p className="mt-2 flex flex-wrap items-center gap-x-3 text-sm text-white/75">
                          {lead.about?.rating && Number(lead.about.rating) > 0 && <span className="inline-flex items-center gap-1 font-semibold text-[#46d369]"><Star className="h-3.5 w-3.5 fill-current" />{lead.about.rating}</span>}
                          {lead.about?.year && <span>{lead.about.year}</span>}{lead.about?.genre && <span>{lead.about.genre}</span>}
                        </p>
                        {lead.about?.plot && <p className="mt-2 line-clamp-3 text-sm text-white/85 drop-shadow">{lead.about.plot}</p>}
                        <div className="mt-4 flex flex-wrap gap-2">
                          <button type="button" disabled={waiting} onClick={() => (kind === "movie" ? void watch({ kind, item: lead.item }) : void open(kind as Vod, lead.item))} className="inline-flex items-center gap-2 rounded-md bg-white px-5 py-2 text-sm font-bold text-black hover:bg-white/85" data-testid="button-hero-play"><Play className="h-4 w-4 fill-current" /> Play</button>
                          <button type="button" onClick={() => void open(kind as Vod, lead.item)} className="inline-flex items-center gap-2 rounded-md bg-white/25 px-5 py-2 text-sm font-semibold text-white hover:bg-white/35" data-testid="button-hero-info"><Info className="h-4 w-4" /> More info</button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
                {board?.rows.map((shelf) => (
                  <Shelf key={shelf.name} shelf={shelf} onAll={shelf.name ? () => browse(kind, shelf.name) : undefined}>
                    {shelf.items.map((item) => (
                      <Poster key={item.id} item={item} className="w-[136px] shrink-0" on={current?.kind === kind && current.item.id === item.id && !current.episode} outcome={outcomes[key({ kind, item })]} disabled={waiting}
                        onOpen={() => void open(kind as Vod, item)} onTest={() => void test({ kind, item })} testId={`button-play-${kind}-${item.id}`} />
                    ))}
                  </Shelf>
                ))}
                {board?.loading && <p className="flex items-center gap-2 py-6 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Loading titles…</p>}
                {board && !board.loading && board.rows.length < board.total && (
                  <button type="button" className={cn(ghost, "my-6")} onClick={() => void fetchShelves(kind as Vod)} data-testid="button-more-shelves">Show more categories ({(board.total - board.rows.length).toLocaleString()} left)</button>
                )}
              </div>
            ) : (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-x-3 gap-y-4 px-1 pt-2" data-testid="poster-wall">
                {listed.map((target) => (
                  <Poster key={target.item.id} item={target.item} on={current?.kind === kind && current.item.id === target.item.id && !current.episode} outcome={outcomes[key(target)]} disabled={waiting}
                    onOpen={() => void open(kind as Vod, target.item)} onTest={() => void test(target)} testId={`button-play-${kind}-${target.item.id}`} />
                ))}
              </ul>
            )}
            {!home && !random && items.length > 0 && items.length < matched && (
              <button type="button" className={cn(ghost, "my-4")} disabled={busy} onClick={() => void fetchItems(kind, category, asked, true)} data-testid="button-more">
                {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Show {Math.min(PAGE, matched - items.length)} more
              </button>
            )}
          </div>

          {detail && (
            <div className="absolute inset-0 z-30 overflow-y-auto bg-black/70 p-4 backdrop-blur-sm md:p-8" onClick={(e) => { if (e.target === e.currentTarget) setDetail(null); }} data-testid="title-page">
              <div className="relative mx-auto max-w-4xl overflow-hidden rounded-xl bg-[#181818] shadow-2xl">
                <button type="button" aria-label="Close" onClick={() => setDetail(null)} className="absolute right-3 top-3 z-10 grid h-9 w-9 place-items-center rounded-full bg-black/70 text-white hover:bg-black" data-testid="button-close-title"><X className="h-5 w-5" /></button>
                <div className="relative flex min-h-[240px] items-end bg-black">
                  <Picture src={detail.info?.backdrop || detail.info?.image || detail.item.image} name={detail.item.name} className={cn("absolute inset-0 h-full w-full", !detail.info?.backdrop && "scale-110 opacity-50 blur-2xl")} />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#181818] via-[#181818]/40 to-transparent" />
                  <div className="relative flex items-end gap-5 p-6">
                    <Picture src={detail.info?.image || detail.item.image} name={detail.item.name} className="hidden aspect-[2/3] w-28 shrink-0 rounded-md shadow-2xl sm:block" />
                    <div className="min-w-0">
                      <h3 className="text-3xl font-bold leading-tight">{detail.info?.name || detail.item.name}</h3>
                      {detail.kind === "movie" && (
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <button type="button" disabled={waiting} onClick={() => void watch({ kind: "movie", item: detail.item })} className="inline-flex items-center gap-2 rounded-md bg-white px-5 py-2 text-sm font-bold text-black hover:bg-white/85" data-testid="button-title-play"><Play className="h-4 w-4 fill-current" /> Play</button>
                          <button type="button" className={ghost} disabled={outcomes[key({ kind: "movie", item: detail.item })] === "running"} onClick={() => void test({ kind: "movie", item: detail.item })}><FlaskConical className="h-3.5 w-3.5" /> Test</button>
                          <Verdict outcome={outcomes[key({ kind: "movie", item: detail.item })]} />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                <div className="p-6 pt-3">
                  {detail.problem && <p className="py-2 text-sm text-[#ff9a8f]" role="alert">{detail.problem}</p>}
                  {!detail.info && !detail.problem && <p className="flex items-center gap-2 py-2 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Opening {detail.item.name}…</p>}
                  {detail.info && (
                    <>
                      <p className="flex flex-wrap items-center gap-x-3 text-sm text-white/70">
                        {detail.info.rating && Number(detail.info.rating) > 0 && <span className="inline-flex items-center gap-1 font-semibold text-[#46d369]"><Star className="h-3.5 w-3.5 fill-current" />{detail.info.rating}</span>}
                        {detail.info.year && <span>{detail.info.year}</span>}
                        {detail.info.duration && detail.info.duration !== "00:00:00" && <span>{detail.info.duration}</span>}
                        {detail.kind === "series" && <span>{seasons(detail.info).length} {seasons(detail.info).length === 1 ? "season" : "seasons"}</span>}
                        {detail.info.genre && <span>{detail.info.genre}</span>}
                      </p>
                      {detail.info.plot && <p className="mt-3 max-w-3xl text-sm leading-relaxed text-white/85">{detail.info.plot}</p>}
                      {(detail.info.cast || detail.info.director) && (
                        <p className="mt-3 text-xs text-white/50">
                          {detail.info.cast && <><span className="text-white/35">Cast: </span>{detail.info.cast}</>}
                          {detail.info.cast && detail.info.director && " · "}
                          {detail.info.director && <><span className="text-white/35">Director: </span>{detail.info.director}</>}
                        </p>
                      )}
                      {detail.kind === "series" && seasons(detail.info).length === 0 && <p className="mt-4 text-sm text-white/60">The server lists no episodes for this show.</p>}
                      {detail.kind === "series" && seasons(detail.info).length > 0 && (
                        <>
                          <div className="mt-5 flex flex-wrap items-center gap-2" role="tablist" aria-label="Seasons">
                            {seasons(detail.info).map((s) => (
                              <button key={s.season} type="button" role="tab" aria-selected={s.season === detail.season} onClick={() => setDetail({ ...detail, season: s.season })} data-testid={`tab-season-${s.season}`}
                                className={cn("rounded-full px-4 py-1.5 text-sm font-medium", s.season === detail.season ? "bg-white text-black" : "bg-white/10 text-white/85 hover:bg-white/20")}>
                                Season {s.season} <span className="opacity-55">· {s.episodes.length}</span>
                              </button>
                            ))}
                            <button type="button" className={cn(ghost, "ml-auto")} disabled={busy} onClick={() => void testThese(episodes)}><FlaskConical className="h-3.5 w-3.5" /> Test this season</button>
                          </div>
                          <ul className="mt-3 divide-y divide-white/10">
                            {episodes.map((target) => {
                              const episode = target.episode!;
                              const outcome = outcomes[key(target)];
                              return (
                                <li key={episode.id} className={cn("group flex items-center gap-1 rounded-lg", current?.episode?.id === episode.id ? "bg-white/15" : "hover:bg-white/10")}>
                                  <button type="button" disabled={waiting} onClick={() => void watch(target, episodes)} className="flex min-w-0 grow items-center gap-4 p-3 text-left" data-testid={`button-play-episode-${episode.id}`}>
                                    <span className="num w-6 shrink-0 text-center text-xl text-white/50">{episode.episode}</span>
                                    <span className="relative shrink-0">
                                      <Picture src={episode.image} name={`E ${episode.episode}`} className="aspect-video w-32 rounded-md" />
                                      <span className="absolute inset-0 grid place-items-center opacity-0 transition-opacity group-hover:opacity-100"><span className="grid h-9 w-9 place-items-center rounded-full border border-white bg-black/60"><Play className="h-4 w-4 fill-white" /></span></span>
                                    </span>
                                    <span className="min-w-0 grow">
                                      <span className="flex items-baseline justify-between gap-3"><span className="truncate text-[15px] font-semibold">{plainTitle(episode)}</span>{episode.duration && episode.duration !== "00:00:00" && <span className="num shrink-0 text-xs text-white/50">{episode.duration}</span>}</span>
                                      {episode.plot && <span className="mt-0.5 line-clamp-2 text-xs text-white/60">{episode.plot}</span>}
                                      <Verdict outcome={outcome} />
                                    </span>
                                  </button>
                                  <button type="button" onClick={() => void test(target)} disabled={busy || outcome === "running"} title="Test without playing" className={cn(ghost, "mr-2 shrink-0 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100")}>Test</button>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {current && current.kind !== "live" && (
            <div className="absolute inset-0 z-40 flex flex-col bg-black" data-testid="theatre">
              <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                <button type="button" onClick={stop} className="inline-flex items-center gap-2 rounded-full px-2 py-1.5 text-sm font-semibold text-white hover:bg-white/15" data-testid="button-stop-stream"><ArrowLeft className="h-5 w-5" /> Back</button>
                <div className="min-w-0 grow">
                  <div className="truncate text-lg font-bold" data-testid="text-player-title">{title}</div>
                  {sub && <div className="truncate text-xs text-white/60">{sub}</div>}
                </div>
                <Verdict outcome={outcomes[key(current)]} full />
                {playing && <Elsewhere playing={playing} />}
              </div>
              <div className="grid min-h-0 grow place-items-center px-4 pb-3">
                <StreamScreen playing={playing} waiting={waiting} title={title} sub={sub} onPrev={step(-1)} onNext={step(1)} className="mx-auto max-h-full max-w-full lg:h-full lg:w-auto" />
              </div>
              {playing && browserTrouble(playing).length > 0 && <p className="shrink-0 px-4 pb-3 text-center text-xs text-white/50">{browserTrouble(playing).join(" ")}</p>}
            </div>
          )}
      </div>
      </div>
    </div>
  );
}
