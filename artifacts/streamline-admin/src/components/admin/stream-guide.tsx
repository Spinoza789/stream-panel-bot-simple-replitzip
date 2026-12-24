import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  useListStreamTest, usePlayStreamTest, useGetStreamTestSeries, useGetStreamTestEpg, useGetStreamTestMovie, useGetStreamTestShelves,
  useGetStreamLibrary, useChangeStreamLibrary, getGetStreamLibraryQueryKey, useGetStreamTestCatchup, useGetStreamTestSimilar, type StreamLibrary, type StreamLibraryEntry, type StreamLibraryChange, type StreamReminder,
  type StreamTestSource, type StreamTestOpened, type StreamTestItem, type StreamTestResult, type StreamTestListInputKind, type StreamTestCategory,
  type StreamTestSeries, type StreamTestTitle, type StreamTestEpisode, type StreamTestProgramme, type StreamTestShelf,
} from "@workspace/api-client-react";
import { ArrowLeft, Bell, BellRing, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Download, Expand, Eye, EyeOff, Heart, History, Home, Info, List, Loader2, Lock, LockOpen, Maximize2, Minimize2, Moon, Play, Tv, Plus, RotateCcw, Search, Square, Star, Undo2, X } from "lucide-react";
import { StreamScreen, browserTrouble, saveForVlc, type NowPlaying } from "@/components/admin/stream-player";
import { cn } from "@/lib/utils";
import { errorMessage } from "@/lib/format";

type Kind = StreamTestListInputKind;
type Vod = "movie" | "series";
export type Outcome = StreamTestResult | { failed: string } | "running";
type Current = { kind: Kind; item: StreamTestItem; episode?: StreamTestEpisode; season?: string; catchup?: StreamTestProgramme; skip?: number; afresh?: boolean }; // catchup: a programme that has been on, replayed; skip: minutes into it
type Replay = { item: StreamTestItem; days: number; programmes: StreamTestProgramme[] | null; day: string; problem?: string };
type Detail = { kind: Vod; item: StreamTestItem; info: StreamTestTitle | StreamTestSeries | null; season: string; problem?: string; more?: StreamTestItem[] };

const SECTIONS: { kind: Kind; title: string; all: string; count: "live" | "movies" | "series"; hint: string }[] = [
  { kind: "live", title: "TV Guide", all: "All channels", count: "live", hint: "Search channels" },
  { kind: "movie", title: "Movies", all: "Home", count: "movies", hint: "Search movies" },
  { kind: "series", title: "TV Shows", all: "Home", count: "series", hint: "Search shows" },
];
const PAGE = 100;
type Show = "" | "popular" | "latest" | "unwatched" | "watching";
// Ways of looking at the films or shows on a page.
const SHOWS: { show: Show; label: string }[] = [{ show: "", label: "All" }, { show: "popular", label: "Popular" }, { show: "latest", label: "Latest" }, { show: "unwatched", label: "Not watched" }, { show: "watching", label: "Watching" }];
// Two lists of channels that come from the library and not from the server.
const FAVOURITES = "\u2605 Favourites";
const RECENT = "Recently watched";
const EMPTY: StreamLibrary = { favourites: [], history: [], reminders: [], hidden: [], pin: false };
// How servers name the groups a PIN is kept on; the server also flags the ones it marks as adult itself.
const ADULT = /adult|xxx|18\s?\+|\+\s?18|porn|erotic/i;
const asItem = (entry: StreamLibraryEntry): StreamTestItem => ({ id: entry.id, name: entry.name, category: entry.category, image: entry.image });
const SLOT = 1800;      // the guide is ruled in half hours
const SLOTS = 4;        // and shows two hours at a time
const LATEST = 56;      // how many half hours ahead the guide can be moved: into tomorrow evening
const IDLE = 3 * 3600_000;   // a channel left on this long with nobody touching anything is asked about
const RUN = 3;               // episodes that follow one another by themselves before the viewer is asked
const SLEEP = [15, 30, 45, 60, 90, 120];
type Found = { q: string } & Partial<Record<Kind, { items: StreamTestItem[]; matched: number }>>;
type UpNext = { target: Current; among: Current[]; until: number; ask: boolean };

/** A small card over the picture that counts down to something: "{n}" in the title is the seconds left. */
function Prompt({ until, title, sub, go, stay, onGo, onStay, testId }: { until: number; title: string; sub?: string; go?: string; stay: string; onGo?: () => void; onStay: () => void; testId: string }) {
  const [left, setLeft] = useState(() => Math.max(0, Math.ceil((until - Date.now()) / 1000)));
  useEffect(() => { const timer = window.setInterval(() => setLeft(Math.max(0, Math.ceil((until - Date.now()) / 1000))), 500); return () => window.clearInterval(timer); }, [until]);
  return (
    <div className="absolute bottom-24 right-6 z-40 w-80 max-w-[calc(100%-3rem)] rounded-xl border border-white/15 bg-[#141414]/95 p-4 text-white shadow-2xl backdrop-blur" role="alertdialog" data-testid={testId}>
      <div className="text-xs font-bold uppercase tracking-wider text-white/60">{title.replace("{n}", String(left))}</div>
      {sub && <div className="mt-1 line-clamp-2 text-sm font-semibold">{sub}</div>}
      <div className="mt-3 flex gap-2">
        {onGo && <button type="button" className="rounded-md bg-white px-4 py-1.5 text-sm font-bold text-black hover:bg-white/85" onClick={onGo} data-testid={`${testId}-go`}>{go}</button>}
        <button type="button" className="rounded-md bg-white/15 px-4 py-1.5 text-sm font-semibold hover:bg-white/25" onClick={onStay} data-testid={`${testId}-stay`}>{stay}</button>
      </div>
    </div>
  );
}
// Live TV wears a deep-blue television look; films and shows sit on near-black, like a streaming service.
export const SKY = "linear-gradient(165deg,#000a2e 0%,#001a57 45%,#0036a3 100%)";
const CINEMA = "#141414";
export const SPECTRUM = "linear-gradient(90deg,#ff9e00,#ff0d55,#9d00d9,#0072ff)";
const ghost = "inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/5 px-3 py-1.5 text-xs font-medium text-white/90 hover:bg-white/15 disabled:opacity-40";
const hour = (unix: number) => {
  const when = new Date(unix * 1000);
  return `${when.getHours() % 12 || 12}.${String(when.getMinutes()).padStart(2, "0")}${when.getHours() >= 12 ? "pm" : "am"}`;
};
const midnight = (when: Date) => new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime();
/** Today, Yesterday, Tomorrow, or the day by name. */
const dayName = (unix: number) => {
  const when = new Date(unix * 1000);
  const back = Math.round((midnight(new Date()) - midnight(when)) / 86_400_000);
  return back === 0 ? "Today" : back === 1 ? "Yesterday" : back === -1 ? "Tomorrow" : when.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
};
/** "01:41:52" or "52:10" as seconds; 0 when the server did not say. */
const seconds = (length?: string) => { const parts = (length ?? "").split(":").map(Number); return parts.length >= 2 && parts.every(Number.isFinite) ? parts.reduce((sum, part) => sum * 60 + part, 0) : 0; };
const clockOf = (at: number) => `${Math.floor(at / 3600) ? `${Math.floor(at / 3600)}:${String(Math.floor(at / 60) % 60).padStart(2, "0")}` : Math.floor(at / 60)}:${String(Math.floor(at) % 60).padStart(2, "0")}`;
const seasons = (info: Detail["info"]) => (info && "seasons" in info ? info.seasons : []);

const TMDB = /^https?:\/\/image\.tmdb\.org\/t\/p\/([a-z0-9_]+)\/([\w.-]+)$/i;
// The size to ask TMDB for: small pictures stay as listed, large ones come down to what a poster tile or a wide banner needs.
const fitting = (listed: string, wide?: boolean) => (wide ? (/^(original|w1920)/.test(listed) ? "w1280" : listed) : /^(original|w1280|w780|w600|w500)/.test(listed) ? "w342" : listed);

/** A poster or logo, fetched through this site so plain-http artwork still loads; a tile with initials stands in when there is none. */
export function Picture({ src, name, className, contain, wide }: { src?: string; name: string; className?: string; contain?: boolean; wide?: boolean }) {
  // Most artwork sits on TMDB, which any browser can load directly and which serves each picture at several sizes: asking it
  // for one that fits is far quicker than passing a full-size poster through this site. If that fails, this site fetches it.
  const direct = src ? TMDB.exec(src) : null;
  const [tried, setTried] = useState(0);
  useEffect(() => setTried(0), [src]);
  const broken = tried > (direct ? 1 : 0);
  if (!src || broken) {
    const initials = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).slice(0, 2).map((word) => word[0]).join("").toUpperCase();
    return <div className={cn("grid place-items-center bg-white/10 text-sm font-semibold text-white/50", className)} aria-hidden>{initials || "?"}</div>;
  }
  const address = direct && tried === 0 ? `https://image.tmdb.org/t/p/${fitting(direct[1], wide)}/${direct[2]}` : `/api/admin/stream-test/picture?u=${encodeURIComponent(src)}`;
  return <img src={address} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setTried((count) => count + 1)}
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

/** Why something would not play, in a few words; nothing when it did or is still starting. */
const trouble = (outcome: Outcome | undefined) => (!outcome || outcome === "running" ? "" : "failed" in outcome ? outcome.failed.replace(/\.$/, "") : outcome.ok ? "" : outcome.verdict.replace(/\.$/, ""));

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
export function NowShowing({ playing, waiting, title, sub, outcome, onStop, onPrev, onNext, children, about, idle, compact, side, overlay, onKey, onProblem, extra }: {
  playing: NowPlaying | null; waiting: boolean; title: string; sub?: string; outcome?: Outcome; onStop: () => void; onPrev?: () => void; onNext?: () => void;
  children?: ReactNode; about?: ReactNode; idle?: ReactNode; compact?: boolean; // compact: a small screen above the guide, with only what is on
  side?: boolean; // stacked in a narrow column beside the guide
  overlay?: Parameters<typeof StreamScreen>[0]["overlay"]; onKey?: Parameters<typeof StreamScreen>[0]["onKey"]; onProblem?: Parameters<typeof StreamScreen>[0]["onProblem"]; extra?: ReactNode;
}) {
  const notes = playing ? browserTrouble(playing) : [];
  return (
    <div className={cn("grid shrink-0 gap-4", compact ? "md:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]" : "md:grid-cols-[minmax(0,11fr)_minmax(0,9fr)]", side && "lg:grid-cols-1")}>
      <StreamScreen playing={playing} waiting={waiting} title={title} sub={sub} onPrev={onPrev} onNext={onNext} idle={idle} overlay={overlay} onKey={onKey} onProblem={onProblem} extra={extra} />
      <div className={cn("min-h-0 min-w-0 md:overflow-y-auto", compact ? "md:max-h-[13.5rem]" : "md:max-h-[42vh]", side && "lg:max-h-none")}>
        <h2 className="line-clamp-2 text-2xl font-semibold leading-tight tracking-tight text-white" data-testid="text-player-title">{title}</h2>
        {sub && <p className="mt-1 truncate text-sm text-white/65">{sub}</p>}
        {!compact && <div className="mt-2"><Verdict outcome={outcome} full /></div>}
        {compact && trouble(outcome) && <p className="mt-2 text-sm text-[#ff9a8f]" role="alert" data-testid="text-unavailable">Not available right now: {trouble(outcome)}.</p>}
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

/** One poster: click to open it; the heart keeps it in My List, and a tick says it has been watched. */
function Poster({ item, on, watched, loved, onOpen, onLove, onForget, part, disabled, testId, className }: {
  item: StreamTestItem; on?: boolean; watched?: boolean; loved?: boolean; onOpen: () => void; onLove: () => void; disabled?: boolean; testId: string; className?: string;
  onForget?: () => void; // on the row of what has been watched: take it off
  part?: number;         // how much of it has been watched, 0 to 1, when it was left part-way
}) {
  return (
    <li className={cn("group relative", className)}>
      <button type="button" disabled={disabled} onClick={onOpen} className="block w-full text-left" data-testid={testId}>
        <span className={cn("relative block overflow-hidden rounded-md ring-2 transition-transform duration-200 group-hover:z-10 group-hover:scale-[1.06]", on ? "ring-white" : "ring-transparent group-hover:ring-white/80")}>
          <Picture src={item.image} name={item.name} className={cn("aspect-[2/3] w-full", watched && "opacity-60")} />
          <span className="absolute inset-0 grid place-items-center bg-black/40 opacity-0 transition-opacity group-hover:opacity-100"><span className="grid h-11 w-11 place-items-center rounded-full bg-white text-black"><Play className="h-5 w-5 fill-current" /></span></span>
          {watched && !onForget && <span className="absolute left-1.5 top-1.5 inline-flex items-center gap-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-bold text-white" data-testid="tag-watched"><Check className="h-3 w-3" /> WATCHED</span>}
          {watched && <span className="absolute inset-x-0 bottom-0 h-1 bg-white/25"><span className="block h-full bg-[#e50914]" style={{ width: `${Math.round((part || 1) * 100)}%` }} /></span>}
        </span>
        <span className="mt-1.5 line-clamp-2 text-[13px] font-medium leading-tight text-white/85">{item.name}</span>
      </button>
      {onForget && <button type="button" onClick={onForget} title="Remove from Watch it again" aria-label={`Remove ${item.name} from Watch it again`} data-testid="button-forget"
        className="absolute left-1.5 top-1.5 z-10 grid h-7 w-7 place-items-center rounded-full bg-black/80 text-white opacity-0 hover:bg-[#e50914] focus:opacity-100 group-hover:opacity-100 max-md:opacity-100"><X className="h-3.5 w-3.5" /></button>}
      <button type="button" onClick={onLove} title={loved ? "Remove from My List" : "Add to My List"} aria-label={loved ? "Remove from My List" : "Add to My List"} aria-pressed={loved} data-testid="button-love"
        className={cn("absolute right-1.5 top-1.5 z-10 grid h-7 w-7 place-items-center rounded-full bg-black/70 text-white hover:bg-black focus:opacity-100 group-hover:opacity-100", loved ? "opacity-100" : "opacity-0")}><Heart className={cn("h-3.5 w-3.5", loved && "fill-[#e50914] text-[#e50914]")} /></button>
    </li>
  );
}

/** One category as a row of posters that slides sideways. */
function Shelf({ shelf, children, onAll, plain }: { shelf: StreamTestShelf; children: ReactNode; onAll?: () => void; plain?: boolean }) {
  const row = useRef<HTMLUListElement>(null);
  const slide = (by: number) => row.current?.scrollBy({ left: by * row.current.clientWidth * 0.85, behavior: "smooth" });
  const arrow = "absolute top-0 z-20 hidden h-[calc(100%-2.6rem)] w-10 place-items-center bg-black/60 text-white opacity-0 transition-opacity hover:bg-black/80 group-hover/shelf:opacity-100 md:grid";
  return (
    <section className="mt-6" data-testid="shelf">
      <button type="button" onClick={onAll} disabled={!onAll} className="group/title mb-2 flex items-baseline gap-2 text-left">
        <h3 className="text-lg font-semibold text-white">{shelf.name || "All titles"}</h3>
        {!plain && <span className="text-xs text-white/45 group-hover/title:text-white">{shelf.count.toLocaleString()} · see all ›</span>}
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
  const change = useChangeStreamLibrary();
  const kept = useGetStreamLibrary({ query: { queryKey: getGetStreamLibraryQueryKey(), staleTime: Infinity, retry: false } });
  const [library, setLibrary] = useState<StreamLibrary>(EMPTY);
  const [picks, setPicks] = useState<Partial<Record<Vod, StreamTestShelf[]>>>({});
  const [peek, setPeek] = useState<number | null>(null);   // full screen: the channel being looked at in the banner, before it is chosen
  const [panel, setPanel] = useState(false);                // full screen: the channel list
  const [digits, setDigits] = useState("");                 // full screen: a channel number being keyed in
  const typing = useRef(0);
  const peeking = useRef(0);
  const player = usePlayStreamTest();
  const seriesInfo = useGetStreamTestSeries();
  const movieInfo = useGetStreamTestMovie();
  const shelfList = useGetStreamTestShelves();
  const epg = useGetStreamTestEpg();
  const kept_ = useGetStreamTestCatchup();
  const alike = useGetStreamTestSimilar();
  const [archive, setArchive] = useState<Record<string, number>>({});   // channel -> days of catch-up it has
  const [replay, setReplay] = useState<Replay | null>(null);             // the catch-up list of one channel
  const [programme, setProgramme] = useState<{ item: StreamTestItem; on: StreamTestProgramme } | null>(null); // a programme looked at in the guide
  const [picking, setPicking] = useState(false);                         // full screen: choosing a group in the channel list
  const [bell, setBell] = useState(false);
  const [show, setShow] = useState<Show>("");                              // films and shows: popular, latest, not watched or being watched
  const [ahead, setAhead] = useState(0);                                 // full screen: how many programmes on from now the bar is showing
  const [episodeList, setEpisodeList] = useState<string | null>(null);   // over a playing episode: the season whose episodes are listed
  const turn = useRef(0);
  const [found, setFound] = useState<Found | null>(null);                // one search across channels, films and shows
  const finding = useRef(0);
  const previous = useRef<Current | null>(null);                         // the channel that was on before this one
  const [lastName, setLastName] = useState("");
  const [managing, setManaging] = useState(false);                       // the drawer: choosing which groups to hide
  const regrouped = useRef(false);
  const [upNext, setUpNext] = useState<UpNext | null>(null);             // the episode that follows the one that has just ended
  const runOn = useRef(0);                                               // episodes that have followed on with nobody touching anything
  const touched = useRef(Date.now());
  const [idleAsk, setIdleAsk] = useState<number | null>(null);           // "still watching?": when playback stops unless someone answers
  const [sleepAt, setSleepAt] = useState<number | null>(null);           // the sleep timer: when playback stops
  const [sleepMenu, setSleepMenu] = useState(false);
  const [sleepSoon, setSleepSoon] = useState(false);
  const [note, setNote] = useState("");
  const [adult, setAdult] = useState(false);                             // the PIN has been given: adult groups are open until locked again or the page is left
  const unlocked = useRef(false);
  const [pinAsk, setPinAsk] = useState<{ mode: "enter" | "create" | "change"; then?: () => void } | null>(null);
  const [pin, setPin] = useState({ now: "", next: "", again: "" });
  const [pinSaid, setPinSaid] = useState("");
  const [folded, setFolded] = useState<Record<string, boolean>>({});      // the drawer: countries opened or closed by hand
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
  const [wide, setWide] = useState(() => { try { return window.localStorage.getItem("stream-guide-wide") === "1"; } catch { return false; } });
  const more = useRef<HTMLDivElement>(null);
  const asking = useRef(new Set<string>());
  const sheet = useRef<HTMLDivElement>(null);
  const loadMore = useRef(() => undefined as void);
  const latest = useRef(0);
  const section = SECTIONS.find((s) => s.kind === kind)!;
  const rich = opened.mode === "xtream"; // a plain playlist file has no guide, artwork details or seasons
  const where = opened.host || "your line";
  const key = (target: Current) => (target.episode ? `episode:${target.episode.id}` : target.catchup ? `catchup:${target.item.id}:${target.catchup.start}:${target.skip ?? 0}` : `${target.kind}:${target.item.id}`);

  useEffect(() => { const timer = window.setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000); return () => window.clearInterval(timer); }, []);
  useEffect(() => { if (kept.data) setLibrary(kept.data); }, [kept.data]);

  // Favourites and what has been watched live on the server, so they are the same on every device.
  const alter = (body: StreamLibraryChange) => void change.mutateAsync({ data: body }).then(setLibrary).catch(() => undefined);
  const about_ = (of: Kind, item: StreamTestItem) => ({ kind: of, id: item.id, name: item.name.slice(0, 200), image: (item.image ?? "").slice(0, 500), category: item.category.slice(0, 120) });
  const loved = (of: Kind, id: string) => library.favourites.some((e) => e.kind === of && e.id === id);
  const seen = (of: Kind, id: string) => library.history.find((e) => e.kind === of && e.id === id);
  const love = (of: Kind, item: StreamTestItem) => {
    const on = loved(of, item.id);
    setLibrary((old) => ({ ...old, favourites: on ? old.favourites.filter((e) => !(e.kind === of && e.id === item.id)) : [{ ...about_(of, item), at: Math.floor(Date.now() / 1000), episodes: [], position: 0, length: 0, episode: "", positions: {} }, ...old.favourites] }));
    alter({ action: on ? "unfavourite" : "favourite", ...about_(of, item) });
  };
  // Reminders: a programme that is coming up, to be told about a minute before it starts.
  const reminded = (id: string, start: number) => library.reminders.some((r) => r.id === id && r.start === start);
  const remind = (item: { id: string; name: string; image?: string; category: string }, on: { title: string; start: number; end: number }) => {
    const had = reminded(item.id, on.start);
    const entry: StreamReminder = { id: item.id, name: item.name.slice(0, 200), image: (item.image ?? "").slice(0, 500), category: item.category.slice(0, 120), title: on.title.slice(0, 200) || "Programme", start: on.start, end: on.end };
    setLibrary((old) => ({ ...old, reminders: had ? old.reminders.filter((r) => !(r.id === item.id && r.start === on.start)) : [...old.reminders, entry].sort((a, b) => a.start - b.start) }));
    alter({ action: had ? "unremind" : "remind", kind: "live", ...entry });
  };
  const due = library.reminders.filter((r) => r.start - 60 <= now && now < r.end);
  // Taking a title out of what has been watched, and with it where it was left.
  const forget = (of: Kind, id: string) => { setLibrary((old) => ({ ...old, history: old.history.filter((e) => !(e.kind === of && e.id === id)) })); alter({ action: "forget", kind: of, id }); };
  // Where a film or an episode was left, when that is far enough in to be worth going back to.
  const left = (of: Kind, id: string, episode?: string) => { const entry = seen(of, id); const at = entry ? (episode ? entry.positions[episode] ?? 0 : of === "movie" ? entry.position : 0) : 0; return at > 30 ? at : 0; };
  // ---- the PIN on adult groups: they are left out of every list, and opening one asks for it
  const flagged = new Set(Object.values(categories).flatMap((each) => each ?? []).filter((c) => c.adult).map((c) => c.name));
  const adultGroup = (name: string) => Boolean(name) && (flagged.has(name) || ADULT.test(name));
  const shut = (name: string) => !unlocked.current && adultGroup(name);
  const askPin = (then?: () => void, mode?: "change") => { setPin({ now: "", next: "", again: "" }); setPinSaid(""); setPinAsk({ mode: mode ?? (library.pin ? "enter" : "create"), then }); };
  const givePin = async (e: FormEvent) => {
    e.preventDefault();
    if (!pinAsk || change.isPending) return;
    const four = (value: string) => /^\d{4}$/.test(value);
    if (pinAsk.mode === "enter" ? !four(pin.now) : !four(pin.next) || (pinAsk.mode === "change" && !four(pin.now))) { setPinSaid("A PIN is four digits."); return; }
    if (pinAsk.mode !== "enter" && pin.next !== pin.again) { setPinSaid("The two PINs are not the same."); return; }
    try {
      setLibrary(await change.mutateAsync({ data: pinAsk.mode === "enter" ? { action: "unlock", pin: pin.now } : { action: "pin", pin: pin.next, ...(pinAsk.mode === "change" && { old: pin.now }) } }));
      const then = pinAsk.then;
      setPinAsk(null);
      if (pinAsk.mode !== "change") { unlocked.current = true; setAdult(true); }
      then?.();
    } catch (problem) { setPinSaid(errorMessage(problem)); setPin((old) => ({ ...old, now: "" })); }
  };
  const lockAgain = () => {
    unlocked.current = false; setAdult(false);
    if (current && adultGroup(current.item.category)) stop();
    browse(kind, adultGroup(category) ? "" : category, adultGroup(category) ? "" : asked);
  };
  // Rows made for the viewer: more from the categories they watch and keep, or a mixed handful before there is anything to go on.
  const fetchPicks = async (of: Vod) => {
    if (picks[of]) return;
    setPicks((old) => ({ ...old, [of]: [] }));
    const watched = library.history.filter((e) => e.kind === of);
    const mine = [...watched, ...library.favourites.filter((e) => e.kind === of)].filter((e) => e.category);
    const skip = new Set(watched.map((e) => e.id));
    const from = async (name: string, category: string) => {
      const found = await list.mutateAsync({ data: { ...source, kind: of, limit: 24, shuffle: true, ...(category && { category }), ...(unlocked.current && { adult: true }) } }).catch(() => null);
      const items = (found?.items ?? []).filter((item) => !skip.has(item.id)).slice(0, 18);
      return items.length >= 4 ? [{ name, count: items.length, items }] : [];
    };
    const rows: StreamTestShelf[] = [];
    if (!mine.length) rows.push(...await from("Picked for you", ""));
    else {
      const tally = new Map<string, number>();
      for (const e of mine) tally.set(e.category, (tally.get(e.category) ?? 0) + 1);
      const top = [...tally].sort((a, b) => b[1] - a[1])[0][0];
      rows.push(...await from("Top picks for you", top));
      const because = watched.filter((e) => e.category && e.category !== top).filter((e, i, all) => all.findIndex((x) => x.category === e.category) === i).slice(0, 2);
      if (!because.length && watched[0]?.category) because.push(watched[0]);
      for (const e of because) rows.push(...await from(`Because you watched ${e.name}`, e.category));
    }
    setPicks((old) => ({ ...old, [of]: rows }));
  };

  // What is on over the next few hours, asked for a screenful of channels at a time; a channel with no guide simply shows none.
  const fetchGuide = async (ids: string[]) => {
    if (!rich || !ids.length) return;
    for (const id of ids) asking.current.add(id);
    // The rows in view first, so their programmes are not kept waiting by the rest of the list.
    for (let at = 0, size = 14; at < ids.length; at += size, size = 50) {
      try {
        const found = await epg.mutateAsync({ data: { ...source, ids: ids.slice(at, at + size) } });
        setGuide((old) => { const next = { ...old }; for (const g of found.guides) next[g.id] = g.programmes; return next; });
        if (found.guides.some((g) => g.catchup > 0)) setArchive((old) => { const next = { ...old }; for (const g of found.guides) if (g.catchup > 0) next[g.id] = g.catchup; return next; });
      } catch { /* the guide is a nicety */ }
    }
  };

  const fetchItems = async (of: Kind, within: string, q: string, more = false, shuffle = false, how: Show = show) => {
    const turn = ++latest.current;
    setBusy(true); setProblem("");
    try {
      const found = await list.mutateAsync({ data: { ...source, kind: of, limit: shuffle ? 5 : PAGE, shuffle, offset: more ? items.length : 0, ...(q && { q }), ...(within && { category: within }), ...(how && of !== "live" && { show: how }), ...(unlocked.current && { adult: true }) } });
      if (turn !== latest.current) return [];
      setItems((old) => (more ? [...old, ...found.items] : found.items));
      setMatched(found.matched); setRandom(shuffle);
      setCategories((old) => ({ ...old, [of]: found.categories }));
      setTotals((old) => ({ ...old, [of]: found.total }));
      if (of === "live" && !more) void fetchGuide(found.items.slice(0, 24).map((item) => item.id));  // the rest as they are scrolled to
      return found.items;
    } catch (e) {
      if (turn === latest.current) { setProblem(errorMessage(e)); if (!more) setItems([]); }
      return [];
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  };
  // The front page of films or shows: a few categories at a time, each with its first titles, and one title up in lights.
  const fetchShelves = async (of: Vod, afresh = false) => {
    const have = afresh ? undefined : shelves[of];
    if (have?.loading || (have && have.rows.length >= have.total)) return;
    setShelves((old) => ({ ...old, [of]: { total: have?.total ?? 0, rows: have?.rows ?? [], loading: true } }));
    try {
      const found = await shelfList.mutateAsync({ data: { ...source, kind: of, offset: have?.rows.length ?? 0, limit: 6, ...(unlocked.current && { adult: true }) } });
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

  // The way of looking at a page is kept while moving between genres, and dropped on the way home or to another section.
  const browse = (of: Kind, within: string, q = "", how: Show = of === kind && of !== "live" && (within || q) ? show : "") => {
    if (within && shut(within)) { askPin(() => browse(of, within, q, how)); return; }
    if (of !== "live" && current?.kind === "live") stop(); // films and shows have no screen in the corner to keep a channel on
    setFound(null); setShow(how); setKind(of); setCategory(within); setTyped(q); setAsked(q); setItems([]); setDetail(null); setRandom(false); setProblem(""); setShift(0);
    if (of === "live" && (within === FAVOURITES || within === RECENT)) {  // channels from the library: nothing to ask the server but their guide
      latest.current += 1; setBusy(false);
      void fetchGuide(library[within === FAVOURITES ? "favourites" : "history"].filter((e) => e.kind === "live").slice(0, 60).map((e) => e.id));
      return;
    }
    if (of !== "live" && !within && !q && !how) {  // the front page; the list call still runs once, quietly, for the categories and totals
      latest.current += 1; setBusy(false);
      void fetchShelves(of); void fetchPicks(of);
      if (!categories[of]) void list.mutateAsync({ data: { ...source, kind: of, limit: 1 } }).then((found) => {
        setCategories((old) => ({ ...old, [of]: found.categories })); setTotals((old) => ({ ...old, [of]: found.total }));
      }).catch(() => undefined);
      return;
    }
    void fetchItems(of, within, q, false, false, how);
  };
  // One box finds channels, films and shows together; "see all" then opens the full list of one of them.
  const search = (e: FormEvent) => {
    e.preventDefault();
    const q = typed.trim().slice(0, 80);
    if (!q) { setFound(null); if (asked) browse(kind, category, ""); return; }
    const mine = ++finding.current;
    setFound({ q });
    for (const of of ["live", "movie", "series"] as Kind[]) {
      const put = (got: { items: StreamTestItem[]; matched: number }) => { if (mine === finding.current) setFound((old) => (old && old.q === q ? { ...old, [of]: got } : old)); };
      void list.mutateAsync({ data: { ...source, kind: of, limit: 18, q, ...(unlocked.current && { adult: true }) } }).then((got) => put({ items: got.items, matched: got.matched })).catch(() => put({ items: [], matched: 0 }));
    }
  };

  // The latest choice always wins: a channel can be changed while the last one is still being fetched.
  const watch = async (target: Current, among: Current[] = []) => {
    if (shut(target.item.category)) { askPin(() => void watch(target, among)); return; }
    const mine = ++turn.current;
    if (target.kind === "live" && !target.catchup && current?.kind === "live" && current.item.id !== target.item.id) { previous.current = { kind: "live", item: current.item }; setLastName(current.item.name); }
    setUpNext(null); setNote("");
    setCurrent(target); setPlaying(null); setWaiting(true); setQueue(among); setEpisodeList(null);
    if (target.kind === "live") setDetail(null); // a film or episode plays over its page, which is still there on the way back
    setOutcomes((old) => ({ ...old, [key(target)]: "running" }));
    if (target.kind === "live") void fetchGuide([target.item.id]);
    try {
      const again = target.catchup;
      // A live channel is handed straight to the screen, which finds out for itself what it carries; films and episodes are looked at first.
      const result = await player.mutateAsync({ data: { ...source, kind: target.kind, id: target.item.id, ...(target.episode && { episode: target.episode.id }), ...(again && { catchup: again.start, skip: target.skip ?? 0 }),
        ...(target.kind === "live" && !again && rich && { instant: true }) } });
      if (mine !== turn.current) return;
      setOutcomes((old) => ({ ...old, [key(target)]: result }));
      if (result.ok && result.ticket) {
        const about = detail && detail.item.id === target.item.id ? detail.info : null;
        setPlaying({ ...result, live: target.kind === "live" && !again, ...(again && { paced: Math.max(60, again.end - again.start - (target.skip ?? 0) * 60) }),
          ...(target.kind !== "live" && { runtime: seconds(target.episode ? target.episode.duration : about?.duration), startAt: target.afresh ? 0 : left(target.kind, target.item.id, target.episode?.id) }) });
        alter({ action: "watched", ...about_(target.kind, target.item), ...(target.episode && { episode: target.episode.id }) });
        if (target.kind !== "live") setPicks((old) => ({ ...old, [target.kind]: undefined }));  // the rows made for the viewer are worked out again
      }
    } catch (e) {
      if (mine === turn.current) setOutcomes((old) => ({ ...old, [key(target)]: { failed: errorMessage(e) } }));
    } finally {
      if (mine === turn.current) setWaiting(false);
    }
  };
  // Where the viewer has got to in a film or episode, kept so it can be picked up there on any device.
  const mark = (at: number, length: number) => {
    if (!current || current.kind === "live") return;
    alter({ action: "progress", kind: current.kind, id: current.item.id, position: Math.min(86400, at), length: Math.min(86400, length), ...(current.episode && { episode: current.episode.id }) });
  };
  // A film or show opens onto its own page first: what it is about, then Play, or its seasons and episodes.
  const open = async (of: Vod, item: StreamTestItem) => {
    if (!rich) { void watch({ kind: of, item }); return; }  // a playlist file has nothing more to say about a title
    setDetail({ kind: of, item, info: null, season: "" });
    sheet.current?.scrollTo({ top: 0 });
    const still = (old: Detail | null) => old && old.kind === of && old.item.id === item.id;
    // Titles like this one, for the foot of the page: the same kinds of story, the same people.
    void alike.mutateAsync({ data: { ...source, kind: of, id: item.id } })
      .then((found) => setDetail((old) => (still(old) ? { ...old!, more: found.items } : old))).catch(() => setDetail((old) => (still(old) ? { ...old!, more: [] } : old)));
    try {
      const info = await (of === "movie" ? movieInfo : seriesInfo).mutateAsync({ data: { ...source, id: item.id } });
      setDetail((old) => (still(old) ? { ...old!, info, season: seasons(info)[0]?.season ?? "" } : old));
    } catch (e) {
      setDetail((old) => (still(old) ? { ...old!, problem: errorMessage(e) } : old));
    }
  };

  // Catch-up: what a channel's server has kept, a day at a time.
  const openReplay = async (item: StreamTestItem) => {
    setProgramme(null);
    setReplay({ item, days: archive[item.id] ?? 0, programmes: null, day: "" });
    const still = (old: Replay | null) => old && old.item.id === item.id;
    try {
      const found = await kept_.mutateAsync({ data: { ...source, id: item.id } });
      setReplay((old) => (still(old) ? { ...old!, days: found.days, programmes: found.programmes, day: found.programmes[0] ? dayName(found.programmes[0].start) : "" } : old));
    } catch (e) {
      setReplay((old) => (still(old) ? { ...old!, programmes: [], problem: errorMessage(e) } : old));
    }
  };
  const again = (item: StreamTestItem, on: StreamTestProgramme, skip = 0) => { setReplay(null); void watch({ kind: "live", item, catchup: on, skip }); };
  // A reminder that has come due: over to its channel.
  const answer = (r: StreamReminder, go: boolean) => {
    remind(r, r);
    if (!go) return;
    if (kind !== "live") browse("live", "");
    void watch({ kind: "live", item: { id: r.id, name: r.name, category: r.category, image: r.image } }, kind === "live" ? listed : []);
  };

  // The episode of the open show that was on last, to carry on with.
  const lastEpisode = (() => {
    if (!detail || detail.kind !== "series") return null;
    const last = seen("series", detail.item.id)?.episode;
    for (const each of seasons(detail.info)) {
      const among: Current[] = each.episodes.map((episode) => ({ kind: "series" as Kind, item: detail.item, episode, season: each.season }));
      const found = among.find((target) => target.episode!.id === last);
      if (found) return { ...found, among };
    }
    return null;
  })();
  const season = seasons(detail?.info ?? null).find((s) => s.season === detail?.season);
  const episodes: Current[] = detail && season ? season.episodes.map((episode) => ({ kind: "series" as Kind, item: detail.item, episode, season: season.season })) : [];
  const own = kind === "live" && (category === FAVOURITES || category === RECENT);
  const channels = own ? library[category === FAVOURITES ? "favourites" : "history"].filter((e) => e.kind === "live" && !shut(e.category)).slice(0, 60).map(asItem) : items;
  const listed: Current[] = channels.map((item) => ({ kind, item }));
  const mine = (of: Vod, shelf: "favourites" | "history") => library[shelf].filter((e) => e.kind === of && !shut(e.category)).map(asItem);
  const home = kind !== "live" && !category && !asked && !random && !show;
  const board = kind !== "live" ? shelves[kind] : undefined;
  // Previous and next walk the list the current title came from: its season, or the channels on screen.
  const at = current ? queue.findIndex((t) => key(t) === key(current)) : -1;
  const step = (by: number) => (at >= 0 && queue[at + by] ? () => void watch(queue[at + by], queue) : undefined);

  const known = categories[kind];
  // Groups the viewer has hidden: left out of the lists, the chips and the remote's group picker until shown again.
  const hiddenOf = (of: Kind) => new Set(library.hidden.filter((each) => each.startsWith(`${of}:`)).map((each) => each.slice(of.length + 1)));
  const hiddenNames = hiddenOf(kind);
  const visible = known?.filter((c) => !hiddenNames.has(c.name));
  const hide = (names: string[], on: boolean) => {
    const marked = names.map((name) => `${kind}:${name}`);
    regrouped.current = true;
    setLibrary((old) => ({ ...old, hidden: [...old.hidden.filter((each) => !marked.includes(each)), ...(on ? marked : [])] }));
    alter({ action: on ? "hide" : "unhide", kind, names });
  };
  // Done choosing: the lists are fetched again without what was hidden.
  const manage = () => {
    if (managing && regrouped.current) {
      regrouped.current = false;
      if (kind !== "live" && !category && !asked && !show) { setShelves((old) => ({ ...old, [kind]: undefined })); void fetchShelves(kind, true); }
      else if (!own) browse(kind, category, asked);
    }
    setManaging(!managing);
  };
  const total = totals[kind] ?? opened.counts[section.count];
  const noun = kind === "live" ? "channels" : kind === "movie" ? "movies" : "shows";
  const live = kind === "live";
  // ---- full screen, the way a set-top box does it: a banner with what is on, a channel list, and the remote's keys
  const favouriteChannels = library.favourites.filter((e) => e.kind === "live").length;
  const recentChannels = library.history.filter((e) => e.kind === "live").length;
  const lists = [...(favouriteChannels ? [FAVOURITES] : []), ...(recentChannels ? [RECENT] : [])];
  const here = current?.kind === "live" ? listed.findIndex((t) => t.item.id === current.item.id) : -1;
  const tune = (index: number) => { const target = listed[index]; setPeek(null); setAhead(0); if (target && (index !== here || current?.catchup)) void watch(target, listed); };
  // Every group the channel list can show, in the order of the drawer; the remote steps through them.
  const groups = ["", ...lists, ...(categories.live?.filter((c) => !library.hidden.includes(`live:${c.name}`) && !shut(c.name)).map((c) => c.name) ?? [])];
  const groupName = (name: string) => (name === "" ? "All channels" : name === FAVOURITES ? "Favourites" : name);
  const regroup = (name: string) => { setPicking(false); setPeek(null); if (name !== category || asked) browse("live", name); };
  const hop = (by: number) => { if (groups.length > 1) regroup(groups[(Math.max(0, groups.indexOf(category)) + by + groups.length) % groups.length]); };
  const look = (index: number) => {
    const next = Math.max(0, Math.min(listed.length - 1, index));
    setPeek(next); setAhead(0);
    if (listed[next] && !guide[listed[next].item.id]) void fetchGuide([listed[next].item.id]);
    window.clearTimeout(peeking.current); peeking.current = window.setTimeout(() => setPeek(null), 9000);
  };
  const recall = () => { if (previous.current) void watch(previous.current, listed); };
  // A channel number keyed in, on the page or in full screen: it is acted on once the keys go quiet. 0 alone is the channel before.
  const punch = (pressed: string) => {
    const keyed = (digits + pressed).slice(-3);
    setDigits(keyed);
    window.clearTimeout(typing.current);
    typing.current = window.setTimeout(() => { setDigits(""); if (Number(keyed) === 0) recall(); else if (listed[Number(keyed) - 1]) tune(Number(keyed) - 1); }, 1500);
  };
  const remote = (pressed: string, whole: boolean) => {
    if (kind !== "live") return false;
    if (/^[0-9]$/.test(pressed) && listed.length) { punch(pressed); return true; }
    if (!whole) return false;
    if (panel && pressed === "arrowleft") { hop(-1); return true; }
    if (panel && pressed === "arrowright") { hop(1); return true; }
    if (pressed === "arrowleft") { setAhead((on) => Math.max(0, on - 1)); return true; }   // along the channel's programmes, as a set-top box does
    if (pressed === "arrowright") { setAhead((on) => Math.min(12, on + 1)); return true; }
    if (!listed.length) return false;
    const base = peek ?? Math.max(0, here);
    if (pressed === "arrowup") { look(base - 1); return true; }
    if (pressed === "arrowdown") { look(base + 1); return true; }
    if (pressed === "enter") { if (peek === null) return false; tune(peek); return true; }
    if (pressed === "backspace") { setPeek(null); setPanel(false); setPicking(false); return true; }
    if (pressed === "pageup" || pressed === "+" || pressed === "=") { tune(Math.min(listed.length - 1, here + 1)); return true; }
    if (pressed === "pagedown" || pressed === "-") { tune(Math.max(0, here - 1)); return true; }
    if (pressed === "g") { setPanel((open) => !open); return true; }
    if (pressed === "i") return true;  // shows the banner
    return false;
  };
  // The same number keys anywhere on the page, when nothing is being typed.
  const pageKey = useRef<(event: globalThis.KeyboardEvent) => void>(() => undefined);
  pageKey.current = (event) => {
    const at = event.target as HTMLElement | null;
    if (kind !== "live" || found || !listed.length || event.altKey || event.ctrlKey || event.metaKey || !/^[0-9]$/.test(event.key)) return;
    if (at && (/^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName) || at.isContentEditable || at.closest("[data-player-frame]"))) return;
    event.preventDefault(); punch(event.key);
  };
  useEffect(() => {
    const pressed = (event: globalThis.KeyboardEvent) => pageKey.current(event);
    // Anything pressed says someone is there; moving the pointer says so too, but does not answer a question on the screen.
    const touch = (event: Event) => { touched.current = Date.now(); if (event.type !== "pointermove") { runOn.current = 0; setIdleAsk(null); } };
    window.addEventListener("keydown", pressed);
    for (const name of ["keydown", "pointerdown", "pointermove"]) window.addEventListener(name, touch, true);
    return () => { window.removeEventListener("keydown", pressed); for (const name of ["keydown", "pointerdown", "pointermove"]) window.removeEventListener(name, touch, true); };
  }, []);

  // ---- things that happen by themselves: the next episode, the sleep timer, and a channel nobody is watching
  const rest = (why: string) => { if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); stop(); setNote(why); };
  const follow = (next: UpNext) => { setUpNext(null); void watch(next.target, next.among); };
  const ended = () => {
    if (!current?.episode) return;
    let among = queue;
    let next = at >= 0 ? queue[at + 1] : undefined;
    if (!next && detail && detail.item.id === current.item.id) {  // the last of a season: on to the first of the one after
      const all = seasons(detail.info);
      const after = all[all.findIndex((each) => each.season === current.season) + 1];
      if (after && all.some((each) => each.season === current.season) && after.episodes.length) {
        among = after.episodes.map((episode) => ({ kind: "series" as Kind, item: current.item, episode, season: after.season }));
        next = among[0];
      }
    }
    if (!next) return;
    runOn.current += 1;
    setUpNext({ target: next, among, until: Date.now() + 10_000, ask: runOn.current > RUN });
  };
  const following = useRef(follow); following.current = follow;
  const resting = useRef(rest); resting.current = rest;
  useEffect(() => {
    if (!upNext || upNext.ask) return;
    const timer = window.setTimeout(() => following.current(upNext), Math.max(0, upNext.until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [upNext]);
  useEffect(() => {
    setSleepSoon(false);
    if (sleepAt === null) return;
    const end = window.setTimeout(() => { setSleepAt(null); resting.current("Sleep timer: playback has stopped."); }, Math.max(0, sleepAt - Date.now()));
    const soon = window.setTimeout(() => setSleepSoon(true), Math.max(0, sleepAt - 60_000 - Date.now()));
    return () => { window.clearTimeout(end); window.clearTimeout(soon); };
  }, [sleepAt]);
  const unattended = Boolean(playing) && current?.kind === "live";
  useEffect(() => {
    if (!unattended) { setIdleAsk(null); return; }
    const timer = window.setInterval(() => { if (Date.now() - touched.current > IDLE) setIdleAsk((old) => old ?? Date.now() + 120_000); }, 30_000);
    return () => window.clearInterval(timer);
  }, [unattended]);
  useEffect(() => {
    if (idleAsk === null) return;
    const timer = window.setTimeout(() => { setIdleAsk(null); resting.current("Playback stopped: nobody seemed to be watching."); }, Math.max(0, idleAsk - Date.now()));
    return () => window.clearTimeout(timer);
  }, [idleAsk]);
  const sleepButton = (
    <button type="button" onClick={() => setSleepMenu(!sleepMenu)} aria-expanded={sleepMenu} title={sleepAt ? `Sleep timer: stops at ${hour(sleepAt / 1000)}` : "Sleep timer"} aria-label="Sleep timer" data-testid="button-sleep"
      className={cn("grid h-9 w-9 shrink-0 place-items-center rounded-full hover:bg-white/20", sleepAt || sleepMenu ? "bg-white/20 text-[#ffc400]" : "text-white/90 hover:text-white")}><Moon className={cn("h-4 w-4", sleepAt && "fill-current")} /></button>
  );
  const showEnds = current?.kind === "live" && !current.catchup ? onNow(guide[current.item.id], now)[0]?.end : undefined;
  const sleepOption = (label: string, at_: number | null, on: boolean) => (
    <button key={label} type="button" onClick={() => { setSleepAt(at_); setSleepMenu(false); }} aria-pressed={on} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/10">
      <Check className={cn("h-4 w-4 shrink-0", on ? "opacity-100" : "opacity-0")} /><span className="truncate">{label}</span></button>
  );
  // Drawn inside the picture's frame, so they are there in full screen as well.
  const cards = () => (
    <>
      {upNext && <Prompt testId="up-next" until={upNext.until} title={upNext.ask ? "Still watching?" : "Next episode in {n}"} sub={`S${upNext.target.season}E${upNext.target.episode!.episode} · ${plainTitle(upNext.target.episode!)}`}
        go={upNext.ask ? "Play next episode" : "Play now"} stay={upNext.ask ? "Stop" : "Cancel"} onGo={() => follow(upNext)} onStay={() => setUpNext(null)} />}
      {idleAsk !== null && <Prompt testId="still-watching" until={idleAsk} title="Still watching? Stopping in {n}" sub="Press any key or click anywhere to keep watching." stay="Keep watching" onStay={() => setIdleAsk(null)} />}
      {sleepSoon && sleepAt !== null && idleAsk === null && <Prompt testId="sleep-soon" until={sleepAt} title="Sleep timer: stopping in {n}" stay="Keep watching" onStay={() => setSleepAt(null)} />}
      {sleepMenu && (
        <div className="absolute bottom-16 right-3 z-30 w-60 rounded-xl border border-white/15 bg-[#141414]/95 p-2 text-sm text-white shadow-2xl backdrop-blur" data-testid="sleep-menu">
          <div className="px-2 pb-1 pt-1 text-[11px] font-bold uppercase tracking-wider text-white/50">Sleep timer{sleepAt ? ` · stops at ${hour(sleepAt / 1000)}` : ""}</div>
          {sleepOption("Off", null, sleepAt === null)}
          {showEnds && showEnds * 1000 > Date.now() + 60_000 && sleepOption(`End of this programme (${hour(showEnds)})`, showEnds * 1000, sleepAt === showEnds * 1000)}
          {SLEEP.map((minutes) => sleepOption(`${minutes} minutes`, Date.now() + minutes * 60_000, false))}
        </div>
      )}
    </>
  );
  const round = "grid h-9 w-9 place-items-center rounded-full bg-white/15 text-white hover:bg-white/30";
  // A reminder that has come due, on the page or over the picture in full screen.
  const nudge = (inside: boolean) => due.length > 0 && (
    <div className={cn("absolute z-50 w-80 max-w-[calc(100%-2rem)] space-y-2", inside ? "right-6 top-6" : "bottom-4 right-4")} data-testid="reminder-due">
      {due.slice(0, 3).map((r) => (
        <div key={`${r.id}:${r.start}`} className="overflow-hidden rounded-xl border border-white/20 bg-[#00103f]/95 text-white shadow-2xl backdrop-blur" role="alert">
          <div className="h-[3px]" style={{ background: SPECTRUM }} />
          <div className="flex items-start gap-3 p-3">
            <BellRing className="mt-0.5 h-5 w-5 shrink-0 text-[#ffc400]" />
            <div className="min-w-0 grow">
              <div className="text-[11px] font-bold uppercase tracking-wide text-white/60">{r.start > now ? `Starts at ${hour(r.start)}` : "On now"}</div>
              <div className="truncate font-semibold">{r.title}</div>
              <div className="truncate text-xs text-white/65">{r.name}</div>
              <div className="mt-2 flex gap-2">
                <button type="button" onClick={() => answer(r, true)} className="rounded-full bg-white px-3.5 py-1 text-xs font-bold text-[#001a57] hover:bg-white/85" data-testid="reminder-watch">Watch</button>
                <button type="button" onClick={() => answer(r, false)} className="rounded-full bg-white/15 px-3.5 py-1 text-xs font-semibold text-white hover:bg-white/30" data-testid="reminder-dismiss">Dismiss</button>
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
  const sky = ({ whole, bar }: { whole: boolean; bar: boolean }) => {
    if (!whole || kind !== "live" || current?.kind !== "live") return null;
    const index = peek ?? here;
    const target = listed[index] ?? current;
    const coming = onNow(guide[target.item.id], now);
    const later = Math.min(ahead, Math.max(0, coming.length - 1));
    const what = coming.slice(later);
    const other = peek !== null && peek !== here;
    const place = target.item.category || groupName(category);
    const old = !other ? current.catchup : undefined;  // a programme being replayed
    return (
      <>
        {nudge(true)}
        {digits && <div className="num absolute right-8 top-8 z-10 rounded-lg bg-[#00103f]/90 px-5 py-2 text-4xl font-bold text-white">{digits.padStart(3, "-")}</div>}
        {panel && (
          <div className="absolute inset-y-0 left-0 z-10 flex w-[27rem] max-w-[85%] flex-col bg-gradient-to-r from-[#000a2e] via-[#000a2e]/95 to-[#000a2e]/85 text-white backdrop-blur-sm" data-testid="sky-list">
            <div className="h-[3px] shrink-0" style={{ background: SPECTRUM }} />
            <div className="flex shrink-0 items-center gap-3 px-5 py-4">
              <button type="button" className={round} onClick={() => hop(-1)} title="Group before (←)" aria-label="Group before" data-testid="sky-group-before"><ChevronLeft className="h-5 w-5" /></button>
              <button type="button" onClick={() => setPicking(!picking)} aria-expanded={picking} title="Choose a group" data-testid="sky-group"
                className="flex min-w-0 grow items-center justify-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-base font-bold hover:bg-white/20">
                <span className="truncate">{groupName(category)}</span><ChevronDown className={cn("h-4 w-4 shrink-0 transition-transform", picking && "rotate-180")} />
              </button>
              <button type="button" className={round} onClick={() => hop(1)} title="Group after (→)" aria-label="Group after" data-testid="sky-group-after"><ChevronRight className="h-5 w-5" /></button>
              <button type="button" className={round} onClick={() => { setPanel(false); setPicking(false); }} aria-label="Close the channel list"><X className="h-4 w-4" /></button>
            </div>
            {picking ? (
              <ul className="min-h-0 grow space-y-1 overflow-y-auto px-3 pb-4 max-lg:pb-44" data-testid="sky-groups">
                {groups.map((name) => (
                  <li key={name}>
                    <button type="button" onClick={() => regroup(name)} className={cn("flex w-full items-center gap-3 rounded-md px-4 py-2.5 text-left text-sm font-semibold", name === category ? "bg-white text-[#001a57]" : "bg-white/10 hover:bg-white/20")}>
                      <span className="grow truncate">{groupName(name)}</span>
                      <span className={cn("num text-xs", name === category ? "text-[#001a57]/70" : "text-white/55")}>{name === "" ? (totals.live ?? "") .toLocaleString() : name === FAVOURITES ? favouriteChannels : name === RECENT ? Math.min(60, recentChannels) : categories.live?.find((c) => c.name === name)?.count.toLocaleString()}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
            <ul className="min-h-0 grow space-y-1 overflow-y-auto px-3 pb-4 max-lg:pb-44">
              {busy && !listed.length && <li className="flex items-center gap-2 px-3 py-3 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</li>}
              {listed.map((t, i) => (
                <li key={t.item.id}>
                  <button type="button" onClick={() => tune(i)} className={cn("flex w-full items-center gap-3 rounded-md px-3 py-2 text-left", i === here ? "bg-white text-[#001a57]" : i === peek ? "bg-white/30" : "bg-white/10 hover:bg-white/20")}>
                    <span className={cn("num w-9 shrink-0 text-right text-sm", i === here ? "text-[#001a57]/70" : "text-white/55")}>{String(i + 1).padStart(3, "0")}</span>
                    <Picture src={t.item.image} name={t.item.name} contain className="h-8 w-12 shrink-0 rounded" />
                    <span className="min-w-0 grow">
                      <span className="block truncate text-sm font-semibold">{t.item.name}</span>
                      <span className={cn("block truncate text-xs", i === here ? "text-[#001a57]/70" : "text-white/60")}>{onNow(guide[t.item.id], now)[0]?.title ?? ""}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            )}
          </div>
        )}
        <div className={cn("absolute bottom-16 right-6 z-10 overflow-hidden", panel ? "left-6 lg:left-[28.5rem]" : "left-6", " rounded-xl border border-white/15 bg-[#00103f]/90 text-white shadow-2xl backdrop-blur transition-opacity duration-300", bar || panel || peek !== null ? "opacity-100" : "pointer-events-none opacity-0")} data-testid="sky-banner">
          <div className="h-[3px]" style={{ background: SPECTRUM }} />
          <div className="flex items-center gap-5 px-5 py-3">
            <span className="num shrink-0 text-3xl font-bold" data-testid="sky-number">{index >= 0 ? String(index + 1).padStart(3, "0") : "···"}</span>
            <Picture src={target.item.image} name={target.item.name} contain className="hidden h-12 w-20 shrink-0 rounded sm:block" />
            <div className="min-w-0 grow">
              <div className="flex items-baseline gap-3">
                <span className="truncate text-xl font-bold" data-testid="sky-name">{target.item.name}</span>
                {place && <button type="button" onClick={() => { setPanel(true); setPicking(true); }} title="Change group" data-testid="sky-banner-group"
                  className="inline-flex max-w-[16rem] shrink-0 items-center gap-1 rounded-full border border-white/25 bg-white/10 px-2.5 py-0.5 text-xs font-semibold text-white/90 hover:bg-white/25"><Tv className="h-3 w-3 shrink-0" /><span className="truncate">{place}</span></button>}
                {other && <span className="shrink-0 rounded bg-white/15 px-2 py-0.5 text-xs font-semibold">Press Enter to watch</span>}
              </div>
              {!other && trouble(outcomes[key(target)]) && <div className="mt-1 text-sm font-semibold text-[#ff9a8f]" role="alert">Not available right now. Choose another channel.</div>}
              {old ? (
                <>
                  <div className="mt-1 flex items-baseline gap-3"><span className="shrink-0 rounded bg-[#ff0d55] px-1.5 py-0.5 text-[10px] font-bold tracking-wide">CATCH UP</span><span className="truncate font-semibold">{old.title}</span><span className="num shrink-0 text-sm text-white/60">{dayName(old.start)} · {hour(old.start)}–{hour(old.end)}</span></div>
                  {old.description && <p className="mt-1 line-clamp-2 max-w-3xl text-sm text-white/70" data-testid="sky-description">{old.description}</p>}
                </>
              ) : what[0] ? (
                <>
                  <div className="mt-1 flex items-center gap-3">
                    <span className={cn("w-10 shrink-0 text-xs font-bold", later ? "text-[#ffc400]" : "text-white/55")}>{later === 0 ? "NOW" : later === 1 ? "NEXT" : "LATER"}</span>
                    <span className="truncate font-semibold" data-testid="sky-title">{what[0].title}</span><span className="num shrink-0 text-sm text-white/60">{later > 0 && dayName(what[0].start) !== "Today" ? `${dayName(what[0].start)} · ` : ""}{hour(what[0].start)}–{hour(what[0].end)}</span>
                    {later > 0 && (
                      <button type="button" onClick={() => remind(target.item, what[0])} aria-pressed={reminded(target.item.id, what[0].start)} data-testid="sky-remind-shown"
                        className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold", reminded(target.item.id, what[0].start) ? "bg-[#ffc400] text-[#001a57]" : "bg-white/15 text-white hover:bg-white/30")}>
                        <Bell className={cn("h-3 w-3", reminded(target.item.id, what[0].start) && "fill-current")} /> {reminded(target.item.id, what[0].start) ? "Reminder set" : "Remind me"}
                      </button>
                    )}
                    <span className="ml-auto flex shrink-0 gap-1">
                      <button type="button" disabled={later <= 0} onClick={() => setAhead(later - 1)} title="Earlier (←)" aria-label="Earlier programme" className="grid h-6 w-6 place-items-center rounded-full bg-white/15 hover:bg-white/30 disabled:opacity-30" data-testid="sky-earlier"><ChevronLeft className="h-4 w-4" /></button>
                      <button type="button" disabled={later >= coming.length - 1} onClick={() => setAhead(later + 1)} title="Later (→)" aria-label="Later programme" className="grid h-6 w-6 place-items-center rounded-full bg-white/15 hover:bg-white/30 disabled:opacity-30" data-testid="sky-later"><ChevronRight className="h-4 w-4" /></button>
                    </span>
                  </div>
                  {later === 0 && <Progress programme={what[0]} now={now} className="mt-1.5 max-w-xl" />}
                  {what[0].description && <p className="mt-1.5 line-clamp-2 max-w-3xl text-sm text-white/70" data-testid="sky-description">{what[0].description}</p>}
                  {what[1] && (
                    <div className="mt-1.5 flex items-center gap-3 text-sm text-white/75">
                      <span className="w-10 shrink-0 text-xs font-bold text-white/55">{later === 0 ? "NEXT" : "THEN"}</span><span className="truncate">{what[1].title}</span><span className="num shrink-0 text-white/55">{hour(what[1].start)}</span>
                      <button type="button" onClick={() => remind(target.item, what[1])} aria-pressed={reminded(target.item.id, what[1].start)} data-testid="sky-remind"
                        className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold", reminded(target.item.id, what[1].start) ? "bg-[#ffc400] text-[#001a57]" : "bg-white/15 text-white hover:bg-white/30")}>
                        <Bell className={cn("h-3 w-3", reminded(target.item.id, what[1].start) && "fill-current")} /> {reminded(target.item.id, what[1].start) ? "Reminder set" : "Remind me"}
                      </button>
                    </div>
                  )}
                </>
              ) : <div className="mt-1 text-sm text-white/55">No programme information</div>}
            </div>
            <div className="flex shrink-0 flex-col items-end gap-2">
              <span className="num text-lg font-semibold">{hour(now)}</span>
              <div className="flex items-center gap-1.5">
                {old && <button type="button" onClick={() => void watch({ kind: "live", item: current.item }, listed)} className="rounded-full bg-white px-4 py-1.5 text-sm font-bold text-[#001a57] hover:bg-white/85" data-testid="sky-live">Back to live</button>}
                {other && <button type="button" onClick={() => tune(peek!)} className="rounded-full bg-white px-4 py-1.5 text-sm font-bold text-[#001a57] hover:bg-white/85" data-testid="sky-watch">Watch</button>}
                {lastName && !old && <button type="button" className={round} onClick={recall} title={`Last channel: ${lastName} (0)`} aria-label="Last channel" data-testid="sky-last"><Undo2 className="h-5 w-5" /></button>}
                <button type="button" className={round} onClick={() => look(Math.max(0, index) - 1)} title="Channel before (↑)" aria-label="Channel before" data-testid="sky-up"><ChevronUp className="h-5 w-5" /></button>
                <button type="button" className={round} onClick={() => look(Math.max(0, index) + 1)} title="Channel after (↓)" aria-label="Channel after" data-testid="sky-down"><ChevronDown className="h-5 w-5" /></button>
                <button type="button" className={cn(round, panel && "bg-white text-[#001a57] hover:bg-white")} onClick={() => setPanel(!panel)} title="Channel list (G)" aria-label="Channel list" data-testid="sky-guide"><List className="h-5 w-5" /></button>
              </div>
            </div>
          </div>
        </div>
      </>
    );
  };
  // How much of a title has been watched: a film, or the episode of a show that was on last.
  const part = (of: Vod, id: string) => { const entry = seen(of, id); return entry && entry.position > 0 && entry.length > 0 ? Math.min(1, entry.position / entry.length) : 0; };
  // Over a film or episode: the way back, what is on, and for a show its other episodes. It sits inside the picture, so it is there in full screen too.
  const stage = ({ bar }: { whole: boolean; bar: boolean }) => {
    if (!current || current.kind === "live") return null;
    const show = current.episode && detail && detail.item.id === current.item.id ? seasons(detail.info) : [];
    const open = episodeList !== null;
    const chosen = show.find((each) => each.season === episodeList) ?? show[0];
    const among: Current[] = chosen ? chosen.episodes.map((episode) => ({ kind: "series" as Kind, item: current.item, episode, season: chosen.season })) : [];
    const notes = playing ? browserTrouble(playing) : [];
    return (
      <>
        <div className={cn("absolute inset-x-0 top-0 z-10 flex items-start gap-3 bg-gradient-to-b from-black/85 to-transparent px-4 pb-12 pt-3 transition-opacity duration-300", bar || open || !playing ? "opacity-100" : "pointer-events-none opacity-0")}>
          <button type="button" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined); stop(); }} className="inline-flex shrink-0 items-center gap-2 rounded-full bg-black/40 px-3 py-1.5 text-sm font-semibold text-white hover:bg-white/20" data-testid="button-stop-stream"><ArrowLeft className="h-5 w-5" /> Back</button>
          <div className="min-w-0 grow pt-0.5">
            <div className="truncate text-lg font-bold" data-testid="text-player-title">{title}</div>
            {sub && <div className="truncate text-xs text-white/65">{sub}</div>}
            {notes.length > 0 && <div className="mt-0.5 truncate text-[11px] text-white/45">{notes.join(" ")}</div>}
          </div>
          {show.length > 0 && <button type="button" onClick={() => setEpisodeList(open ? null : current.season ?? "")} aria-expanded={open} title="Episodes (E)" data-testid="button-episodes"
            className={cn("inline-flex shrink-0 items-center gap-2 rounded-full px-3.5 py-1.5 text-sm font-semibold", open ? "bg-white text-black" : "bg-black/40 text-white hover:bg-white/20")}><List className="h-4 w-4" /> Episodes</button>}
        </div>
        {open && chosen && (
          <div className="absolute inset-y-0 right-0 z-20 flex w-[26rem] max-w-[92%] flex-col bg-[#141414]/95 text-white shadow-2xl backdrop-blur" data-testid="episode-list">
            <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-4">
              <span className="min-w-0 grow truncate text-base font-bold">{current.item.name}</span>
              <button type="button" onClick={() => setEpisodeList(null)} aria-label="Close the episode list" className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white/10 hover:bg-white/25"><X className="h-4 w-4" /></button>
            </div>
            <div className="flex shrink-0 gap-2 overflow-x-auto px-4 pb-3 [scrollbar-width:thin]" role="tablist" aria-label="Seasons">
              {show.map((each) => <button key={each.season} type="button" role="tab" aria-selected={each.season === chosen.season} onClick={() => setEpisodeList(each.season)}
                className={cn("shrink-0 rounded-full px-3.5 py-1 text-sm font-medium", each.season === chosen.season ? "bg-white text-black" : "bg-white/10 text-white/85 hover:bg-white/20")}>Season {each.season}</button>)}
            </div>
            <ul className="min-h-0 grow divide-y divide-white/10 overflow-y-auto px-2 pb-24">
              {among.map((target) => {
                const episode = target.episode!;
                const on = current.episode?.id === episode.id;
                const done = seen("series", current.item.id)?.episodes.includes(episode.id);
                return (
                  <li key={episode.id}>
                    <button type="button" onClick={() => void watch(target, among)} aria-current={on} data-testid={`button-switch-episode-${episode.id}`} className={cn("flex w-full items-center gap-3 rounded-lg p-2 text-left", on ? "bg-white/15" : "hover:bg-white/10")}>
                      <span className="num w-6 shrink-0 text-center text-lg text-white/50">{episode.episode}</span>
                      <Picture src={episode.image} name={`E ${episode.episode}`} className="aspect-video w-24 shrink-0 rounded" />
                      <span className="min-w-0 grow">
                        <span className="block truncate text-sm font-semibold">{plainTitle(episode)}</span>
                        <span className="block text-xs text-white/55">{on ? "Playing now" : done ? "Watched" : episode.duration && episode.duration !== "00:00:00" ? episode.duration : ""}</span>
                      </span>
                      {on && <Play className="h-4 w-4 shrink-0 fill-current" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </>
    );
  };
  const poster = (of: Vod, item: StreamTestItem, className?: string, removable = false) => (
    <Poster key={item.id} item={item} className={className} on={current?.kind === of && current.item.id === item.id && !current.episode} watched={Boolean(seen(of, item.id))} loved={loved(of, item.id)} disabled={waiting}
      part={part(of, item.id)} onForget={removable ? () => forget(of, item.id) : undefined}
      onOpen={() => void open(of, item)} onLove={() => love(of, item)} testId={`button-play-${of}-${item.id}`} />
  );
  const rowOf = (of: Vod, name: string, entries: StreamTestItem[], removable = false) => entries.length > 0 && (
    <Shelf key={name} shelf={{ name, count: entries.length, items: entries }} plain>{entries.slice(0, 30).map((item) => poster(of, item, "w-[136px] shrink-0", removable))}</Shelf>
  );
  const chip = (on: boolean) => cn("shrink-0 whitespace-nowrap rounded-full border px-4 py-1.5 text-sm font-semibold transition-colors",
    on ? "border-white bg-white text-[#001a57] shadow-lg" : "border-white/45 bg-[#0a2f8f] text-white hover:border-white hover:bg-[#1546c4]");
  // The drawer: a chosen row is a solid white tab; the rest are quiet until pointed at.
  const group = (on: boolean) => cn("group/row relative flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[13px] transition-colors",
    on ? cn("bg-white font-bold shadow-lg shadow-black/30", live ? "text-[#001a57]" : "text-black") : "font-medium text-white/75 hover:bg-white/10 hover:text-white");
  const tally = (on: boolean) => cn("num shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums", on ? (live ? "bg-[#001a57]/10 text-[#001a57]" : "bg-black/10 text-black") : "bg-white/[0.07] text-white/50 group-hover/row:text-white/80");
  const emblem = (on: boolean) => cn("grid h-8 w-8 shrink-0 place-items-center rounded-lg", on ? (live ? "bg-[#001a57]/10" : "bg-black/10") : "bg-white/10");
  // Channel groups come named "UK | SPORTS": they are gathered under the country, which is then left off each row.
  const named = (name: string) => { const cut = live ? /^([A-Z]{2,3}) \| (.+)$/.exec(name) : null; return cut ? { region: cut[1], label: cut[2] } : { region: "", label: name.replace(/ \| SERIES$/i, "") }; };
  const shown = (managing ? known : visible)?.filter((c) => c.name.toLowerCase().includes(sift.trim().toLowerCase()));
  const groupRow = (c: StreamTestCategory, label: string) => {
    const off = hiddenNames.has(c.name);
    return managing ? (
      <button key={c.name} type="button" tabIndex={drawer ? 0 : -1} aria-pressed={!off} className={cn(group(false), off && "opacity-50")} onClick={() => hide([c.name], !off)} title={off ? `Show ${c.name}` : `Hide ${c.name}`} data-testid="group-toggle">
        {off ? <EyeOff className="h-4 w-4 shrink-0" /> : <Eye className="h-4 w-4 shrink-0" />}<span className={cn("grow truncate", off && "line-through")}>{label}</span><span className={tally(false)}>{c.count.toLocaleString()}</span>
      </button>
    ) : (
      <button key={c.name} type="button" tabIndex={drawer ? 0 : -1} className={group(category === c.name)} onClick={() => choose(c.name)} title={c.name}>
        {adultGroup(c.name) && (adult ? <LockOpen className="h-3.5 w-3.5 shrink-0 opacity-70" /> : <Lock className="h-3.5 w-3.5 shrink-0 opacity-70" />)}
        <span className="grow truncate">{label}</span><span className={tally(category === c.name)}>{c.count.toLocaleString()}</span>
      </button>
    );
  };
  const regions: { region: string; rows: StreamTestCategory[] }[] = [];
  for (const c of shown ?? []) { const at = regions.find((r) => r.region === named(c.name).region); if (at) at.rows.push(c); else regions.push({ region: named(c.name).region, rows: [c] }); }
  const sectioned = live && !sift.trim() && regions.length > 1;
  const unfolded = (region: string, index: number) => (region in folded ? !folded[region] : index === 0 || (Boolean(category) && named(category).region === region));
  // The guide is asked for only where the list is being looked at: a long list of channels would otherwise keep the server busy.
  const scroller = useRef<HTMLDivElement>(null);
  // Sideways through the guide's hours: a two-finger swipe, a tilted or shifted wheel, or a finger dragged across it.
  const grid = useRef<HTMLDivElement>(null);
  const tv = kind === "live";
  useEffect(() => {
    const el = grid.current;
    if (!el) return;
    const STEP = 90; // this far sideways moves the guide half an hour
    let gone = 0, quiet = 0, x = 0, y = 0, sideways = false;
    const move = (by: number) => setShift((at) => Math.max(0, Math.min(LATEST, at + by)));
    const wheel = (event: WheelEvent) => {
      const across = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
      if (!across || (!event.shiftKey && Math.abs(across) <= Math.abs(event.deltaY))) return;
      event.preventDefault(); // or the browser takes a sideways swipe as "go back"
      gone += event.deltaMode === 1 ? across * 30 : across;
      window.clearTimeout(quiet); quiet = window.setTimeout(() => { gone = 0; }, 250);
      while (Math.abs(gone) >= STEP) { move(Math.sign(gone)); gone -= Math.sign(gone) * STEP; }
    };
    const down = (event: TouchEvent) => { x = event.touches[0].clientX; y = event.touches[0].clientY; sideways = false; };
    const drag = (event: TouchEvent) => {
      const dx = x - event.touches[0].clientX, dy = y - event.touches[0].clientY;
      if (!sideways && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.5) sideways = true;
      if (!sideways) return;
      event.preventDefault();
      while (Math.abs(x - event.touches[0].clientX) >= STEP) { const by = Math.sign(x - event.touches[0].clientX); move(by); x -= by * STEP; }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("touchstart", down, { passive: true });
    el.addEventListener("touchmove", drag, { passive: false });
    return () => { window.clearTimeout(quiet); el.removeEventListener("wheel", wheel); el.removeEventListener("touchstart", down); el.removeEventListener("touchmove", drag); };
  }, [tv, setShift]);
  // Full screen for the channel just chosen; the screen may still be on its way, so it is tried for a moment.
  const fill = () => {
    let tries = 0;
    const go = () => {
      const frame = document.querySelector<HTMLElement>("[data-player-frame]");
      if (frame) { if (!document.fullscreenElement) void frame.requestFullscreen?.().catch(() => undefined); return; }
      if ((tries += 1) < 15) window.setTimeout(go, 150);
    };
    go();
  };
  const settle = useRef(0);
  const inView = useRef(() => undefined as void);
  inView.current = () => {
    const box = scroller.current;
    if (!box || kind !== "live") return;
    const first = Math.max(0, Math.floor(box.scrollTop / 60) - 4);
    const wanted = channels.slice(first, first + Math.ceil(box.clientHeight / 60) + 12).map((item) => item.id).filter((id) => !guide[id] && !asking.current.has(id));
    for (const id of wanted) asking.current.add(id);
    if (wanted.length) void fetchGuide(wanted);
  };
  const scrolled = () => { window.clearTimeout(settle.current); settle.current = window.setTimeout(() => inView.current(), 250); };
  useEffect(() => { scrolled(); }, [channels.length, category, wide]); // eslint-disable-line react-hooks/exhaustive-deps
  // Films and shows: the next categories arrive as the end of the page comes into view.
  const moreShelves = useRef<HTMLDivElement>(null);
  const nextShelves = useRef(() => undefined as void);
  const shelvesLeft = Boolean(home && board && board.rows.length < board.total);
  nextShelves.current = () => { if (home && !board?.loading) void fetchShelves(kind as Vod); };
  useEffect(() => {
    const end = moreShelves.current;
    if (!end || !shelvesLeft) return;
    const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) nextShelves.current(); }, { rootMargin: "600px" });
    watcher.observe(end);
    return () => watcher.disconnect();
  }, [shelvesLeft, board?.rows.length, board?.loading]);
  const toggleWide = () => setWide((on) => { try { window.localStorage.setItem("stream-guide-wide", on ? "0" : "1"); } catch { /* private browsing */ } return !on; });
  // The rest of a long list arrives as the end of it comes into view.
  const wantMore = !home && !own && items.length > 0 && items.length < matched;
  loadMore.current = () => { if (!busy) void fetchItems(kind, category, asked, true); };
  useEffect(() => {
    const end = more.current;
    if (!end || !wantMore) return;
    const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) loadMore.current(); }, { rootMargin: "800px" });
    watcher.observe(end);
    return () => watcher.disconnect();
  }, [wantMore, items.length, busy]);
  const toggleDrawer = () => setDrawer((open) => { try { window.localStorage.setItem("stream-guide-groups", open ? "0" : "1"); } catch { /* private browsing */ } return !open; });
  const choose = (name: string) => { browse(kind, name); if (window.innerWidth < 1024) setDrawer(false); };
  const stop = () => { turn.current += 1; setWaiting(false); setPlaying(null); setCurrent(null); setQueue([]); setEpisodeList(null); setUpNext(null); setSleepMenu(false); };

  const programmes = current?.kind === "live" ? onNow(guide[current.item.id], now) : [];
  const title = current?.catchup ? current.catchup.title || current.item.name : current ? (current.episode ? `${current.item.name} · S${current.season}E${current.episode.episode}` : playing?.name || current.item.name) : `${section.title} on ${where}`;
  const sub = current?.catchup ? `${current.item.name} · ${dayName(current.catchup.start)} ${hour(current.catchup.start)}–${hour(current.catchup.end)}` : current
    ? (current.episode ? plainTitle(current.episode) : programmes[0] ? `${programmes[0].title} · ${hour(programmes[0].start)}–${hour(programmes[0].end)}` : current.item.category)
    : `${total >= 0 ? total.toLocaleString() : "…"} ${noun} · choose one to play it`;
  const pill = "inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-white/10 px-3 py-1 text-xs font-semibold text-white hover:bg-white/25";
  const catchUp = current?.kind === "live" && archive[current.item.id] > 0 && (
    <button type="button" className={cn(pill, "mt-3")} onClick={() => void openReplay(current.item)} data-testid="button-catchup"><RotateCcw className="h-3.5 w-3.5" /> Catch up · last {archive[current.item.id]} days</button>
  );
  const length = current?.catchup ? Math.floor((current.catchup.end - current.catchup.start) / 60) : 0;
  const about = current?.catchup ? (
    <div className="mt-3 space-y-2" data-testid="catchup-now">
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded bg-[#ff0d55] px-1.5 py-0.5 text-[10px] font-bold tracking-wide">CATCH UP</span>
        <button type="button" className={pill} onClick={() => void watch({ kind: "live", item: current.item }, listed)} data-testid="button-back-live"><Tv className="h-3.5 w-3.5" /> Back to live</button>
        <button type="button" className={pill} onClick={() => void openReplay(current.item)}><RotateCcw className="h-3.5 w-3.5" /> More catch up</button>
      </div>
      {current.catchup.description && <p className="line-clamp-2 text-sm text-white/70">{current.catchup.description}</p>}
      {length > 10 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-white/60" data-testid="catchup-skip">Start from
          {Array.from({ length: Math.min(12, Math.ceil(length / 10)) }, (_, i) => i * 10).map((minute) => (
            <button key={minute} type="button" disabled={waiting} onClick={() => again(current.item, current.catchup!, minute)}
              className={cn("num rounded-full px-2.5 py-0.5 font-semibold", (current.skip ?? 0) === minute ? "bg-white text-[#001a57]" : "bg-white/10 text-white hover:bg-white/25")}>{minute === 0 ? "the start" : `${minute} min`}</button>
          ))}
        </div>
      )}
    </div>
  ) : current?.kind === "live" && programmes.length > 0 ? (
    <div className="mt-3 space-y-2" data-testid="epg-now">
      <Progress programme={programmes[0]} now={now} />
      {programmes[0].description && <p className="line-clamp-2 text-sm text-white/70">{programmes[0].description}</p>}
      <ul className="space-y-1 text-sm">
        {programmes.slice(1, 4).map((p) => <li key={p.start} className="flex gap-3"><span className="num w-16 shrink-0 text-white/50">{hour(p.start)}</span><span className="truncate text-white/85">{p.title}</span></li>)}
      </ul>
      {catchUp}
    </div>
  ) : catchUp ? <div>{catchUp}</div> : current?.episode?.plot ? <p className="mt-3 line-clamp-4 text-sm text-white/70">{current.episode.plot}</p> : null;

  // The guide's two hours, ruled in half hours from the last one to strike.
  const from = Math.floor(now / SLOT) * SLOT + shift * SLOT;
  const span = SLOT * SLOTS;
  // Straight to this evening or to tomorrow, without stepping through every half hour.
  const slotsTo = (unix: number) => Math.floor((unix - Math.floor(now / SLOT) * SLOT) / SLOT);
  const today = midnight(new Date(now * 1000)) / 1000;
  const evening = slotsTo(today + 20 * 3600), morrow = slotsTo(today + 86400 + 6 * 3600);
  const jumps = [{ label: "Now", to: 0, on: shift === 0 }, ...(evening > 0 && evening <= LATEST ? [{ label: "Tonight", to: evening, on: shift >= evening && shift < Math.min(morrow, evening + 8) }] : []),
    ...(morrow > 0 && morrow <= LATEST ? [{ label: "Tomorrow", to: morrow, on: shift >= morrow }] : [])];
  const lead = home ? hero[kind as Vod] : undefined;
  // When the line runs out, said at the top of every page: plainly while it is far off, louder in its last week.
  const expiry = (() => {
    const at = opened.account.known ? opened.account.expiresAt : 0;
    if (!at) return null;
    const days = Math.ceil((at - now) / 86400);
    const date = (how: "short" | "long") => new Date(at * 1000).toLocaleDateString("en-GB", { day: "numeric", month: how, year: "numeric" });
    return { full: date("long"),
      label: days <= 0 ? `Expired ${date("short")}` : days <= 7 ? `Expires ${days === 1 ? "tomorrow" : `in ${days} days`} · ${date("short")}` : `Expires ${date("short")}`,
      tone: days <= 0 ? "border-[#ff6b5e]/60 bg-[#ff3b30]/20 text-[#ffb4ad]" : days <= 7 ? "border-[#ffc400]/60 bg-[#ffc400]/15 text-[#ffd95a]" : "border-white/20 bg-white/5 text-white/80" };
  })();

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
        {expiry && <span className={cn("ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold", expiry.tone)} title={`This line expires on ${expiry.full}`} data-testid="text-expiry"><span className="h-1.5 w-1.5 rounded-full bg-current" />{expiry.label}</span>}
        <form onSubmit={search} className={cn("relative", !expiry && "ml-auto")}>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/50" />
          <input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder="Search everything" aria-label="Search channels, movies and shows"
            className={cn("h-9 w-44 border bg-black/30 pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/45 focus:border-white sm:w-56", live ? "rounded-full border-white/25" : "border-white/40")} data-testid={`input-search-${kind}`} />
        </form>
        {live && (
          <button type="button" onClick={() => setBell(!bell)} aria-expanded={bell} title="Reminders" aria-label="Reminders" data-testid="button-reminders"
            className={cn("relative grid h-9 w-9 place-items-center rounded-full hover:bg-white/10 hover:text-white", bell ? "bg-white/15 text-white" : "text-white/70")}>
            <Bell className="h-5 w-5" />
            {library.reminders.length > 0 && <span className="num absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-[#ffc400] px-1 text-[10px] font-bold text-[#001a57]">{library.reminders.length}</span>}
          </button>
        )}
        {(adult || library.pin) && (
          <button type="button" onClick={() => (adult ? lockAgain() : askPin(undefined, "change"))} title={adult ? "Lock the adult groups again" : "Change the adult PIN"} aria-label={adult ? "Lock the adult groups again" : "Change the adult PIN"} data-testid="button-adult-lock"
            className={cn("grid h-9 w-9 place-items-center rounded-full hover:bg-white/10 hover:text-white", adult ? "bg-white/15 text-[#ffc400]" : "text-white/70")}>{adult ? <LockOpen className="h-5 w-5" /> : <Lock className="h-5 w-5" />}</button>
        )}
        {onFull && <button type="button" title="Open as a full page" aria-label="Open as a full page" onClick={onFull} className="grid h-9 w-9 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white" data-testid="button-full-page"><Maximize2 className="h-5 w-5" /></button>}
      </header>

      {live && bell && (
        <div className="absolute right-4 top-14 z-50 w-80 max-w-[calc(100%-2rem)] overflow-hidden rounded-xl border border-white/15 bg-[#00103f] shadow-2xl" data-testid="reminders-list">
          <div className="flex items-center gap-2 px-4 py-3"><span className="grow text-sm font-bold">Reminders</span><button type="button" onClick={() => setBell(false)} aria-label="Close" className="grid h-7 w-7 place-items-center rounded-full text-white/70 hover:bg-white/15 hover:text-white"><X className="h-4 w-4" /></button></div>
          {library.reminders.length === 0 && <p className="px-4 pb-4 text-sm text-white/60">None yet. Choose a programme that is coming up in the guide and press Remind me.</p>}
          <ul className="max-h-80 overflow-y-auto">
            {library.reminders.map((r) => (
              <li key={`${r.id}:${r.start}`} className="flex items-center gap-3 border-t border-white/10 px-4 py-2.5">
                <Picture src={r.image} name={r.name} contain className="h-8 w-12 shrink-0 rounded" />
                <span className="min-w-0 grow">
                  <span className="block truncate text-sm font-semibold">{r.title}</span>
                  <span className="block truncate text-xs text-white/60">{dayName(r.start)} {hour(r.start)} · {r.name}</span>
                </span>
                <button type="button" onClick={() => remind(r, r)} title="Remove this reminder" aria-label="Remove this reminder" className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-white/60 hover:bg-white/15 hover:text-white"><X className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {nudge(false)}
      {digits && !document.fullscreenElement && <div className="num absolute right-6 top-16 z-50 rounded-lg bg-[#00103f]/95 px-5 py-2 text-4xl font-bold text-white shadow-2xl" data-testid="page-digits">{digits.padStart(3, "-")}</div>}
      {note && (
        <div className="absolute bottom-5 left-1/2 z-50 flex -translate-x-1/2 items-center gap-3 rounded-full border border-white/15 bg-black/90 py-2 pl-5 pr-2 text-sm font-semibold shadow-2xl" role="status" data-testid="text-note">
          <Moon className="h-4 w-4 text-[#ffc400]" />{note}<button type="button" onClick={() => setNote("")} aria-label="Dismiss" className="grid h-7 w-7 place-items-center rounded-full text-white/70 hover:bg-white/15 hover:text-white"><X className="h-4 w-4" /></button>
        </div>
      )}
      {pinAsk && (
        <div className="absolute inset-0 z-[60] grid place-items-center bg-black/70 p-4 backdrop-blur-sm" onClick={(e) => { if (e.target === e.currentTarget) setPinAsk(null); }} data-testid="pin-dialog">
          <form onSubmit={givePin} className="w-80 max-w-full rounded-2xl border border-white/15 bg-[#141414] p-5 shadow-2xl">
            <div className="flex items-center gap-2"><Lock className="h-5 w-5 text-[#ffc400]" /><h2 className="grow text-lg font-bold">{pinAsk.mode === "enter" ? "Enter the PIN" : pinAsk.mode === "create" ? "Choose a PIN" : "Change the PIN"}</h2>
              <button type="button" onClick={() => setPinAsk(null)} aria-label="Close" className="grid h-8 w-8 place-items-center rounded-full text-white/70 hover:bg-white/15 hover:text-white"><X className="h-4 w-4" /></button></div>
            <p className="mt-1 text-sm text-white/60">{pinAsk.mode === "enter" ? "Adult groups are locked." : pinAsk.mode === "create" ? "Adult groups are locked. Choose four digits to open them with from now on." : "Give the PIN in use, then the new one."}</p>
            {(["now", "next", "again"] as const).filter((field) => (pinAsk.mode === "enter" ? field === "now" : pinAsk.mode === "create" ? field !== "now" : true)).map((field, index) => (
              <input key={field} type="password" inputMode="numeric" autoComplete="off" maxLength={4} autoFocus={index === 0} value={pin[field]} onChange={(e) => { setPinSaid(""); setPin((old) => ({ ...old, [field]: e.target.value.replace(/\D/g, "").slice(0, 4) })); }}
                placeholder={field === "now" ? (pinAsk.mode === "change" ? "PIN in use" : "PIN") : field === "next" ? "New PIN" : "New PIN again"} aria-label={field === "now" ? "PIN" : field === "next" ? "New PIN" : "New PIN again"} data-testid={`input-pin-${field}`}
                className="mt-3 h-11 w-full rounded-lg border border-white/20 bg-black/40 px-3 text-center text-xl tracking-[0.5em] text-white outline-none placeholder:text-sm placeholder:tracking-normal placeholder:text-white/35 focus:border-white" />
            ))}
            {pinSaid && <p className="mt-2 text-sm text-[#ff9a8f]" role="alert" data-testid="text-pin-problem">{pinSaid}</p>}
            <div className="mt-4 flex items-center gap-3">
              <button type="submit" disabled={change.isPending} className="rounded-md bg-white px-5 py-2 text-sm font-bold text-black hover:bg-white/85 disabled:opacity-50" data-testid="button-pin-go">{pinAsk.mode === "enter" ? "Unlock" : "Save PIN"}</button>
              {pinAsk.mode === "enter" && <button type="button" className="text-sm font-semibold text-white/70 hover:text-white hover:underline" onClick={() => askPin(pinAsk.then, "change")}>Change PIN</button>}
            </div>
          </form>
        </div>
      )}
      {found && (
        <div className="absolute inset-x-0 bottom-0 top-[3.75rem] z-40 overflow-y-auto px-8 pb-10 pt-4" style={{ background: live ? SKY : CINEMA }} data-testid="search-results">
          <div className="flex items-center gap-3">
            <h2 className="min-w-0 grow truncate text-xl font-bold">Results for “{found.q}”</h2>
            <button type="button" className={ghost} onClick={() => { setFound(null); setTyped(asked); }} data-testid="button-close-search"><X className="h-3.5 w-3.5" /> Close</button>
          </div>
          {(["live", "movie", "series"] as Kind[]).map((of) => {
            const got = found[of];
            return (
              <section key={of} className="mt-6" data-testid={`found-${of}`}>
                <div className="flex items-baseline gap-3">
                  <h3 className="text-base font-bold">{of === "live" ? "Channels" : of === "movie" ? "Movies" : "TV Shows"}</h3>
                  {got ? <span className="text-sm text-white/55">{got.matched.toLocaleString()} {got.matched === 1 ? "match" : "matches"}</span> : <Loader2 className="h-4 w-4 animate-spin text-white/60" />}
                  {got && got.matched > got.items.length && <button type="button" className="text-sm font-semibold text-white/85 hover:underline" onClick={() => browse(of, "", found.q)} data-testid={`found-all-${of}`}>See all ›</button>}
                </div>
                {got && got.items.length === 0 && <p className="mt-1 text-sm text-white/45">Nothing by that name.</p>}
                {of === "live" ? (
                  <ul className="mt-2 grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
                    {got?.items.map((item) => (
                      <li key={item.id}>
                        <button type="button" onClick={() => { if (kind !== "live") browse("live", ""); else setFound(null); void watch({ kind: "live", item }, []); }} data-testid={`found-channel-${item.id}`}
                          className="flex w-full items-center gap-3 rounded-md bg-white/10 px-3 py-2 text-left hover:bg-white/20">
                          <Picture src={item.image} name={item.name} contain className="h-9 w-14 shrink-0 rounded" />
                          <span className="min-w-0 grow"><span className="block truncate text-sm font-semibold">{item.name}</span><span className="block truncate text-xs text-white/55">{item.category}</span></span>
                          <Play className="h-3.5 w-3.5 shrink-0 fill-current text-white/70" />
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="mt-2 flex gap-3 overflow-x-auto pb-2 [scrollbar-width:thin]">
                    {got?.items.map((item) => (
                      <Poster key={item.id} item={item} className="w-[136px] shrink-0" on={false} watched={Boolean(seen(of, item.id))} loved={loved(of, item.id)} part={part(of as Vod, item.id)}
                        onOpen={() => { if (kind !== of) browse(of, ""); else setFound(null); void open(of as Vod, item); }} onLove={() => love(of, item)} testId={`found-title-${item.id}`} />
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <div className="flex min-h-0 grow">
      <aside className={cn("shrink-0 overflow-hidden transition-[width] duration-200 max-lg:absolute max-lg:inset-y-0 max-lg:left-0 max-lg:z-30 max-lg:shadow-2xl", drawer ? "w-72" : "w-0")}
        aria-label={live ? "Channel groups" : "Genres"} aria-hidden={!drawer} data-testid="groups-drawer">
        <div className={cn("flex h-full w-72 flex-col border-r border-white/10", live ? "bg-gradient-to-b from-[#00072a] to-[#001245]" : "bg-[#0c0c0c]")}>
          <div className="shrink-0 px-4 pb-3 pt-4">
            <div className="flex items-center gap-2">
              <span className="grow text-[15px] font-bold tracking-tight text-white">{live ? "Channel groups" : "Genres"}</span>
              <span className="num rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-white/60">{visible ? visible.length.toLocaleString() : ""}</span>
              <button type="button" tabIndex={drawer ? 0 : -1} onClick={manage} aria-pressed={managing} title={managing ? "Finish choosing" : "Hide groups you never watch"} data-testid="button-manage-groups"
                className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold", managing ? "bg-white text-black" : "bg-white/10 text-white/75 hover:bg-white/25 hover:text-white")}>{managing ? "Done" : <><EyeOff className="h-3 w-3" /> Hide</>}</button>
            </div>
            <div className="mt-2 h-[2px] w-10 rounded-full" style={{ background: SPECTRUM }} />
            {managing && <p className="mt-2 text-xs text-white/60" data-testid="text-managing">Choose the groups to hide{known && visible && known.length > visible.length ? ` · ${known.length - visible.length} hidden` : ""}. Search still finds what is in them.</p>}
            <div className="relative mt-3">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-white/45" />
              <input value={sift} onChange={(e) => setSift(e.target.value)} tabIndex={drawer ? 0 : -1} placeholder={live ? "Find a group" : "Find a genre"} aria-label={live ? "Find a group" : "Find a genre"} maxLength={60}
                className="h-9 w-full rounded-xl border border-white/10 bg-black/25 pl-9 pr-3 text-sm text-white outline-none placeholder:text-white/40 focus:border-white/60 focus:bg-black/40" />
            </div>
          </div>
          <div className="min-h-0 grow overflow-y-auto px-3 pb-4 [scrollbar-color:rgba(255,255,255,.25)_transparent] [scrollbar-width:thin]">
            {!sift.trim() && (
              <div className="space-y-1 rounded-2xl bg-white/[0.04] p-1.5">
                <button type="button" tabIndex={drawer ? 0 : -1} className={group(!category && !asked)} onClick={() => choose("")}>
                  <span className={emblem(!category && !asked)}>{live ? <Tv className="h-4 w-4" /> : <Home className="h-4 w-4" />}</span><span className="grow truncate">{section.all}</span>
                  {total >= 0 && <span className={tally(!category && !asked)}>{total.toLocaleString()}</span>}
                </button>
                {live && lists.map((name) => (
                  <button key={name} type="button" tabIndex={drawer ? 0 : -1} className={group(category === name)} onClick={() => choose(name)}>
                    <span className={emblem(category === name)}>{name === FAVOURITES ? <Star className="h-4 w-4 fill-[#ffc400] text-[#ffc400]" /> : <History className="h-4 w-4" />}</span>
                    <span className="grow truncate">{name === FAVOURITES ? "Favourites" : name}</span><span className={tally(category === name)}>{name === FAVOURITES ? favouriteChannels : Math.min(60, recentChannels)}</span>
                  </button>
                ))}
              </div>
            )}
            {sectioned ? regions.map((area, index) => {
              const open = unfolded(area.region, index);
              const holds = named(category).region === area.region && Boolean(category) && !lists.includes(category);
              return (
                <section key={area.region || "other"} className="mt-2" data-testid="group-region">
                  {managing && (() => { const all = area.rows.every((c) => hiddenNames.has(c.name)); return (
                    <button type="button" tabIndex={drawer ? 0 : -1} onClick={() => hide(area.rows.map((c) => c.name), !all)} className="float-right mr-8 mt-2 rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] font-semibold text-white/80 hover:bg-white/25" data-testid="region-toggle">{all ? "Show all" : "Hide all"}</button>
                  ); })()}
                  <button type="button" tabIndex={drawer ? 0 : -1} aria-expanded={open} onClick={() => setFolded((old) => ({ ...old, [area.region]: open }))}
                    className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left hover:bg-white/[0.06]">
                    <span className={cn("num grid h-7 min-w-9 place-items-center rounded-lg px-1.5 text-[11px] font-bold tracking-wide", holds ? "text-white" : "bg-white/10 text-white/80")} style={holds ? { background: SPECTRUM } : undefined}>{area.region || "···"}</span>
                    <span className="grow text-[11px] font-semibold uppercase tracking-[0.12em] text-white/45">{area.rows.length} {area.rows.length === 1 ? "group" : "groups"}</span>
                    <ChevronDown className={cn("h-4 w-4 text-white/40 transition-transform", !open && "-rotate-90")} />
                  </button>
                  {open && (
                    <div className="ml-[1.4rem] space-y-0.5 border-l border-white/10 pl-2">
                      {area.rows.map((c) => groupRow(c, named(c.name).label))}
                    </div>
                  )}
                </section>
              );
            }) : (
              <div className="mt-2 space-y-0.5">
                {shown?.map((c) => groupRow(c, live ? c.name : named(c.name).label))}
              </div>
            )}
            {!known && <p className="flex items-center gap-2 px-3 py-2 text-sm text-white/55"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
            {shown?.length === 0 && <p className="px-3 py-2 text-sm text-white/55">Nothing by that name.</p>}
          </div>
        </div>
      </aside>
      <div className="relative z-40 w-0">
        <button type="button" onClick={toggleDrawer} aria-expanded={drawer} title={drawer ? "Hide the list" : live ? "Channel groups" : "Genres"} aria-label={drawer ? "Hide the list" : live ? "Channel groups" : "Genres"} data-testid="button-groups-tag"
          className={cn("absolute left-0 top-28 grid h-16 w-5 place-items-center rounded-r-lg text-white shadow-lg transition-[width] hover:w-7", drawer && "max-lg:left-72")} style={{ background: "linear-gradient(180deg,#ff9e00,#ff0d55,#9d00d9,#0072ff)" }}>
          {drawer ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
      </div>
      <div className={cn("flex min-h-0 min-w-0 grow flex-col pb-4 pl-8 pr-4 pt-2", live && wide && "lg:flex-row-reverse lg:gap-4")}>
          {live && (
            <div className={cn("shrink-0", wide && "lg:w-80")}><NowShowing compact side={wide} playing={playing} waiting={waiting} onStop={stop} onPrev={step(-1)} onNext={step(1)} overlay={(state) => <>{sky(state)}{cards()}</>} extra={sleepButton} onKey={remote} onProblem={(said) => { if (current) setOutcomes((old) => ({ ...old, [key(current)]: { failed: said } })); }}
              title={title} sub={sub} about={about} outcome={current ? outcomes[key(current)] : undefined} /></div>
          )}

          <div className="flex min-h-0 min-w-0 grow flex-col">

          {live && (
            <div className={cn("flex shrink-0 gap-2 overflow-x-auto pb-1.5 [scrollbar-width:thin]", wide ? "mt-3 lg:mt-0" : "mt-3")} role="tablist" aria-label="Channel categories" data-testid="category-chips">
              <button type="button" role="tab" aria-selected={!category} className={chip(!category)} onClick={() => browse(kind, "")} data-testid="button-category-all">{section.all}</button>
              {lists.map((name) => <button key={name} type="button" role="tab" aria-selected={category === name} className={chip(category === name)} onClick={() => browse(kind, name)} data-testid={name === FAVOURITES ? "chip-favourites" : "chip-recent"}>{name}</button>)}
              {visible?.map((c) => <button key={c.name} type="button" role="tab" aria-selected={category === c.name} className={cn(chip(category === c.name), adultGroup(c.name) && "inline-flex items-center gap-1.5")} onClick={() => browse(kind, c.name)}>{adultGroup(c.name) && (adult ? <LockOpen className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />)}{c.name}</button>)}
            </div>
          )}

          <div className={cn("flex shrink-0 flex-wrap items-center gap-2 pb-2", live ? "mt-2 border-b border-white/15" : "mt-1")}>
            <div className="mr-auto min-w-0 text-sm">
              {!home && !live ? (
                <button type="button" className="inline-flex items-center gap-1 text-lg font-bold text-white hover:underline" onClick={() => browse(kind, "")} data-testid="button-back-home"><ChevronLeft className="h-5 w-5" /> {category || (asked ? `Search: ${asked}` : `All ${noun}`)}</button>
              ) : <span className="font-semibold text-white" data-testid={`text-count-${kind}`}>{live ? category || section.all : `${total >= 0 ? total.toLocaleString() : "…"} ${noun}`}</span>}
              <span className="text-white/55"> · {home ? `${(board?.total ?? 0).toLocaleString()} categories` : own ? `${channels.length} ${channels.length === 1 ? "channel" : "channels"}` : `${matched.toLocaleString()} ${asked ? (matched === 1 ? "match" : "matches") : matched === 1 ? noun.slice(0, -1) : noun}`}</span>
            </div>
            {!live && (
              <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Show" data-testid="show-filters">
                {SHOWS.map((each) => (
                  <button key={each.show || "all"} type="button" role="tab" aria-selected={show === each.show} onClick={() => browse(kind, category, asked, each.show)} data-testid={`filter-${each.show || "all"}`}
                    className={cn("rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors", show === each.show ? "bg-white text-black" : "bg-white/10 text-white/80 hover:bg-white/20 hover:text-white")}>{each.label}</button>
                ))}
              </div>
            )}
            {live && lastName && <button type="button" className={ghost} onClick={recall} title="Back to the channel before (0)" data-testid="button-last-channel"><Undo2 className="h-3.5 w-3.5" /> <span className="max-w-[10rem] truncate">{lastName}</span></button>}
            {live && <button type="button" className={cn(ghost, "max-lg:hidden")} onClick={toggleWide} aria-pressed={wide} data-testid="button-expand-guide">{wide ? <><Minimize2 className="h-3.5 w-3.5" /> Screen on top</> : <><Expand className="h-3.5 w-3.5" /> Expand guide</>}</button>}
          </div>

          <div ref={scroller} onScroll={scrolled} className={cn("min-h-[320px] grow overflow-y-auto overflow-x-hidden lg:min-h-0", !live && "pt-2")}>
            {problem && <p className="py-4 text-sm text-[#ff9a8f]" role="alert">{problem}</p>}
            {busy && !channels.length && !problem && <p className="flex items-center gap-2 py-4 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
            {!busy && !home && !channels.length && !problem && <p className="py-4 text-sm text-white/60">{show === "watching" ? "Nothing is part-way through here." : "Nothing found."}</p>}

            {live ? (
              <div data-testid="tv-guide" ref={grid} className="overscroll-x-contain">
                {channels.length > 0 && (
                  <div className="sticky top-0 z-10 flex items-center gap-1 bg-[#00164d] py-2 text-xs shadow-[0_6px_12px_-6px_rgba(0,0,0,.6)]">
                    <div className="flex w-[23.5rem] shrink-0 items-center gap-2 pl-2 font-semibold text-white/90">
                      {jumps.map((jump) => (
                        <button key={jump.label} type="button" onClick={() => setShift(jump.to)} aria-pressed={jump.on} data-testid={`guide-jump-${jump.label.toLowerCase()}`}
                          className={cn("rounded-full px-2.5 py-0.5 text-[11px] font-bold", jump.on ? "bg-white text-[#001a57]" : "bg-white/10 text-white/80 hover:bg-white/25")}>{jump.label}</button>
                      ))}
                      <span className="ml-auto flex gap-1 pr-1">
                        <button type="button" aria-label="Earlier" disabled={shift <= 0} onClick={() => setShift(shift - 1)} className="grid h-6 w-6 place-items-center rounded-full bg-white/10 hover:bg-white/25 disabled:opacity-30"><ChevronLeft className="h-4 w-4" /></button>
                        <button type="button" aria-label="Later" disabled={shift >= LATEST} onClick={() => setShift(shift + 1)} className="grid h-6 w-6 place-items-center rounded-full bg-white/10 hover:bg-white/25 disabled:opacity-30" data-testid="button-guide-later"><ChevronRight className="h-4 w-4" /></button>
                      </span>
                    </div>
                    <div className="hidden grow md:grid" style={{ gridTemplateColumns: `repeat(${SLOTS}, minmax(0, 1fr))` }}>
                      {Array.from({ length: SLOTS }, (_, slot) => <span key={slot} className="num border-l border-white/20 pl-2 text-white/75">{slot === 0 && dayName(from) !== "Today" ? `${dayName(from)} · ` : ""}{hour(from + slot * SLOT)}</span>)}
                    </div>
                  </div>
                )}
                <ul className="space-y-1">
                  {listed.map((target, index) => {
                    const item = target.item;
                    const on = current?.kind === "live" && current.item.id === item.id;
                    const off = Boolean(trouble(outcomes[key(target)]));
                    const star = loved("live", item.id);
                    const what = onNow(guide[item.id], now);
                    const cells = (guide[item.id] ?? []).filter((p) => p.end > from && p.start < from + span);
                    return (
                      <li key={item.id} className="group flex h-14 items-stretch gap-1">
                        <button type="button" onClick={(event) => { if (event.detail < 2) void watch(target, listed); }} onDoubleClick={() => { if (!on) void watch(target, listed); fill(); }} title="Click to watch, double-click for full screen" data-testid={`button-play-live-${item.id}`}
                          className={cn("flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left md:w-[19rem] md:shrink-0", on ? "bg-white text-[#001a57]" : "bg-white/10 hover:bg-white/20")}>
                          <span className={cn("num w-8 shrink-0 text-right text-sm", on ? "text-[#001a57]/70" : "text-white/55")}>{String(index + 1).padStart(3, "0")}</span>
                          <Picture src={item.image} name={item.name} contain className="h-9 w-14 shrink-0 rounded" />
                          <span className="min-w-0 grow">
                            <span className="line-clamp-2 text-sm font-semibold leading-tight" title={item.name}>{item.name}</span>
                            <span className={cn("block truncate text-[11px] md:hidden", on ? "text-[#001a57]/70" : "text-white/55")}>{what[0]?.title}</span>
                          </span>
                          {off && <span className="hidden shrink-0 rounded bg-black/40 px-1.5 py-0.5 text-[10px] font-bold text-[#ff9a8f] md:block">OFF AIR</span>}
                          {on && <Play className="h-3.5 w-3.5 shrink-0 fill-current" />}
                        </button>
                        <button type="button" onClick={() => love("live", item)} aria-pressed={star} title={star ? "Remove from favourites" : "Add to favourites"} aria-label={star ? "Remove from favourites" : "Add to favourites"} data-testid={`button-star-${item.id}`}
                          className={cn("grid w-8 shrink-0 place-items-center rounded-md bg-white/5 hover:bg-white/20", star ? "text-[#ffc400]" : "text-white/30 hover:text-white")}><Star className={cn("h-4 w-4", star && "fill-current")} /></button>
                        {archive[item.id] > 0
                          ? <button type="button" onClick={() => void openReplay(item)} title={`Catch up: the last ${archive[item.id]} days`} aria-label={`Catch up on ${item.name}`} data-testid={`button-catchup-${item.id}`}
                              className="grid w-8 shrink-0 place-items-center rounded-md bg-[#ff0d55]/25 text-white hover:bg-[#ff0d55]/60"><RotateCcw className="h-4 w-4" /></button>
                          : <span className="w-8 shrink-0 max-md:hidden" />}
                        <div className="relative hidden min-w-0 grow md:block">
                          {cells.length === 0 && <div className="absolute inset-0 flex items-center rounded-md bg-white/5 px-3 text-xs text-white/35">{guide[item.id] ? "No programme information" : ""}</div>}
                          {cells.map((p) => {
                            const left = Math.max(0, (p.start - from) / span) * 100;
                            const width = Math.min(100, ((Math.min(p.end, from + span) - from) / span) * 100) - left;
                            const airing = p.start <= now && now < p.end;
                            return (
                              <button key={p.start} type="button" onClick={() => (airing ? void watch(target, listed) : setProgramme({ item, on: p }))} title={`${p.title} · ${hour(p.start)}–${hour(p.end)}${p.description ? `\n${p.description}` : ""}`}
                                style={{ left: `${left}%`, width: `calc(${width}% - 4px)` }} data-testid={airing ? "epg-row" : undefined}
                                className={cn("absolute inset-y-0 overflow-hidden rounded-md px-3 text-left transition-colors", on && airing ? "bg-white text-[#001a57]" : airing ? "bg-white/25 hover:bg-white/35" : "bg-white/10 hover:bg-white/20")}>
                                <span className="flex items-center gap-1.5 text-sm font-medium">{reminded(item.id, p.start) && <Bell className="h-3 w-3 shrink-0 fill-[#ffc400] text-[#ffc400]" />}<span className="truncate">{p.title}</span></span>
                                <span className={cn("num block truncate text-[11px]", on && airing ? "text-[#001a57]/65" : "text-white/50")}>{hour(p.start)}–{hour(p.end)}</span>
                              </button>
                            );
                          })}
                          {now > from && now < from + span && <span className="pointer-events-none absolute inset-y-0 z-[1] w-0.5 bg-[#ff0d55]" style={{ left: `${((now - from) / span) * 100}%` }} />}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : home ? (
              <div data-testid="vod-home">
                {lead && (
                  <div className="relative flex min-h-[300px] items-end overflow-hidden rounded-xl bg-black" data-testid="hero">
                    <Picture wide src={lead.about?.backdrop || lead.item.image} name={lead.item.name} className={cn("absolute inset-0 h-full w-full", !lead.about?.backdrop && "scale-110 opacity-60 blur-2xl")} />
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
                <div data-testid="row-my-list">{rowOf(kind as Vod, "My List", mine(kind as Vod, "favourites"))}</div>
                {board?.rows.filter((shelf) => !hiddenNames.has(shelf.name) && !shut(shelf.name)).map((shelf, index) => (
                  <div key={shelf.name}>
                    <Shelf shelf={shelf} onAll={shelf.name ? () => browse(kind, shelf.name) : undefined}>
                      {shelf.items.map((item) => poster(kind as Vod, item, "w-[136px] shrink-0"))}
                    </Shelf>
                    {/* What has been watched sits under the newest releases, then the rows chosen for the viewer. */}
                    {index === 0 && <>
                      <div data-testid="row-watched">{rowOf(kind as Vod, "Watch it again", mine(kind as Vod, "history"), true)}</div>
                      <div data-testid="row-picks">{picks[kind as Vod]?.map((picked) => rowOf(kind as Vod, picked.name, picked.items.filter((item) => !shut(item.category))))}</div>
                    </>}
                  </div>
                ))}
                {board?.loading && <p className="flex items-center gap-2 py-6 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Loading titles…</p>}
                {shelvesLeft && <div ref={moreShelves} className="h-8" data-testid="more-shelves" />}
              </div>
            ) : (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-x-3 gap-y-4 px-1 pt-2" data-testid="poster-wall">
                {channels.map((item) => poster(kind as Vod, item))}
              </ul>
            )}
            {wantMore && <div ref={more} className="flex items-center gap-2 py-4 text-sm text-white/50" data-testid="more-coming"><Loader2 className="h-4 w-4 animate-spin" /> Loading more…</div>}
          </div>
          </div>

          {detail && (
            <div ref={sheet} className="absolute inset-0 z-30 overflow-y-auto bg-black/70 p-4 backdrop-blur-sm md:p-8" onClick={(e) => { if (e.target === e.currentTarget) setDetail(null); }} data-testid="title-page">
              <div className="relative mx-auto max-w-4xl overflow-hidden rounded-xl bg-[#181818] shadow-2xl">
                <button type="button" aria-label="Close" onClick={() => setDetail(null)} className="absolute right-3 top-3 z-10 grid h-9 w-9 place-items-center rounded-full bg-black/70 text-white hover:bg-black" data-testid="button-close-title"><X className="h-5 w-5" /></button>
                <div className="relative flex min-h-[240px] items-end bg-black">
                  <Picture wide src={detail.info?.backdrop || detail.info?.image || detail.item.image} name={detail.item.name} className={cn("absolute inset-0 h-full w-full", !detail.info?.backdrop && "scale-110 opacity-50 blur-2xl")} />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#181818] via-[#181818]/40 to-transparent" />
                  <div className="relative flex items-end gap-5 p-6">
                    <Picture src={detail.info?.image || detail.item.image} name={detail.item.name} className="hidden aspect-[2/3] w-28 shrink-0 rounded-md shadow-2xl sm:block" />
                    <div className="min-w-0">
                      <h3 className="text-3xl font-bold leading-tight">{detail.info?.name || detail.item.name}</h3>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        {detail.kind === "movie" && <button type="button" disabled={waiting} onClick={() => void watch({ kind: "movie", item: detail.item })} className="inline-flex items-center gap-2 rounded-md bg-white px-5 py-2 text-sm font-bold text-black hover:bg-white/85" data-testid="button-title-play"><Play className="h-4 w-4 fill-current" /> {left("movie", detail.item.id) ? `Resume from ${clockOf(left("movie", detail.item.id))}` : seen("movie", detail.item.id) ? "Play again" : "Play"}</button>}
                        {detail.kind === "movie" && left("movie", detail.item.id) > 0 && <button type="button" disabled={waiting} onClick={() => void watch({ kind: "movie", item: detail.item, afresh: true })} className="inline-flex items-center gap-2 rounded-md bg-white/20 px-4 py-2 text-sm font-semibold text-white hover:bg-white/30" data-testid="button-title-afresh"><RotateCcw className="h-4 w-4" /> Start again</button>}
                        {detail.kind === "series" && lastEpisode && <button type="button" disabled={waiting} onClick={() => void watch(lastEpisode, lastEpisode.among)} className="inline-flex items-center gap-2 rounded-md bg-white px-5 py-2 text-sm font-bold text-black hover:bg-white/85" data-testid="button-title-resume"><Play className="h-4 w-4 fill-current" /> Resume S{lastEpisode.season}E{lastEpisode.episode!.episode}</button>}
                        <button type="button" onClick={() => love(detail.kind, detail.item)} aria-pressed={loved(detail.kind, detail.item.id)} className="inline-flex items-center gap-2 rounded-md bg-white/20 px-4 py-2 text-sm font-semibold text-white hover:bg-white/30" data-testid="button-my-list">
                          {loved(detail.kind, detail.item.id) ? <><Check className="h-4 w-4" /> In My List</> : <><Plus className="h-4 w-4" /> My List</>}
                        </button>
                        {seen(detail.kind, detail.item.id) && <span className="inline-flex items-center gap-1 text-sm font-semibold text-[#46d369]" data-testid="text-watched"><Check className="h-4 w-4" /> {detail.kind === "movie" ? "Watched" : `${seen("series", detail.item.id)?.episodes.length ?? 0} watched`}</span>}
                      </div>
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
                          </div>
                          <ul className="mt-3 divide-y divide-white/10">
                            {episodes.map((target) => {
                              const episode = target.episode!;
                              const watched = seen("series", detail.item.id)?.episodes.includes(episode.id);
                              return (
                                <li key={episode.id} className={cn("group rounded-lg", current?.episode?.id === episode.id ? "bg-white/15" : "hover:bg-white/10")}>
                                  <button type="button" disabled={waiting} onClick={() => void watch(target, episodes)} className="flex w-full min-w-0 items-center gap-4 p-3 text-left" data-testid={`button-play-episode-${episode.id}`}>
                                    <span className="num w-6 shrink-0 text-center text-xl text-white/50">{episode.episode}</span>
                                    <span className="relative shrink-0 overflow-hidden rounded-md">
                                      <Picture src={episode.image} name={`E ${episode.episode}`} className={cn("aspect-video w-32", watched && "opacity-60")} />
                                      <span className="absolute inset-0 grid place-items-center opacity-0 transition-opacity group-hover:opacity-100"><span className="grid h-9 w-9 place-items-center rounded-full border border-white bg-black/60"><Play className="h-4 w-4 fill-white" /></span></span>
                                      {(watched || left("series", detail.item.id, episode.id) > 0) && <span className="absolute inset-x-0 bottom-0 h-1 bg-white/25"><span className="block h-full bg-[#e50914]" style={{ width: `${left("series", detail.item.id, episode.id) && seconds(episode.duration) ? Math.min(100, Math.round((left("series", detail.item.id, episode.id) / seconds(episode.duration)) * 100)) : 100}%` }} /></span>}
                                    </span>
                                    <span className="min-w-0 grow">
                                      <span className="flex items-baseline justify-between gap-3"><span className="truncate text-[15px] font-semibold">{plainTitle(episode)}</span>{episode.duration && episode.duration !== "00:00:00" && <span className="num shrink-0 text-xs text-white/50">{episode.duration}</span>}</span>
                                      {episode.plot && <span className="mt-0.5 line-clamp-2 text-xs text-white/60">{episode.plot}</span>}
                                      {watched && <span className="mt-0.5 inline-flex items-center gap-1 text-xs font-semibold text-[#46d369]" data-testid="tag-episode-watched"><Check className="h-3 w-3" /> Watched</span>}
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </>
                  )}
                  {detail.more === undefined && !detail.problem && <p className="mt-8 flex items-center gap-2 border-t border-white/10 pt-5 text-sm text-white/50"><Loader2 className="h-4 w-4 animate-spin" /> Finding more like this…</p>}
                  {detail.more && detail.more.length > 0 && (
                    <section className="mt-8 border-t border-white/10 pt-5" data-testid="more-like-this">
                      <h4 className="text-lg font-semibold text-white">More like this</h4>
                      <ul className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-x-3 gap-y-4">
                        {detail.more.map((item) => poster(detail.kind, item))}
                      </ul>
                    </section>
                  )}
                </div>
              </div>
            </div>
          )}

          {programme && (
            <div className="absolute inset-0 z-30 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" onClick={(e) => { if (e.target === e.currentTarget) setProgramme(null); }} data-testid="programme-page">
              <div className="relative w-full max-w-lg overflow-hidden rounded-xl border border-white/15 bg-[#00103f] shadow-2xl">
                <div className="h-[3px]" style={{ background: SPECTRUM }} />
                <button type="button" aria-label="Close" onClick={() => setProgramme(null)} className="absolute right-3 top-4 grid h-8 w-8 place-items-center rounded-full bg-white/10 text-white hover:bg-white/25"><X className="h-4 w-4" /></button>
                <div className="p-5">
                  <div className="flex items-center gap-3 pr-10"><Picture src={programme.item.image} name={programme.item.name} contain className="h-9 w-14 shrink-0 rounded" /><span className="min-w-0"><span className="block truncate text-sm font-semibold text-white/85">{programme.item.name}</span>{programme.item.category && <span className="block truncate text-xs text-white/50">{programme.item.category}</span>}</span></div>
                  <h3 className="mt-3 text-2xl font-bold leading-tight">{programme.on.title}</h3>
                  <p className="num mt-1 text-sm text-white/65">{dayName(programme.on.start)} · {hour(programme.on.start)}–{hour(programme.on.end)}</p>
                  {programme.on.description && <p className="mt-3 text-sm leading-relaxed text-white/80">{programme.on.description}</p>}
                  <div className="mt-5 flex flex-wrap gap-2">
                    <button type="button" onClick={() => remind(programme.item, programme.on)} aria-pressed={reminded(programme.item.id, programme.on.start)} data-testid="button-remind"
                      className={cn("inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-bold", reminded(programme.item.id, programme.on.start) ? "bg-[#ffc400] text-[#001a57]" : "bg-white text-[#001a57] hover:bg-white/85")}>
                      <Bell className={cn("h-4 w-4", reminded(programme.item.id, programme.on.start) && "fill-current")} /> {reminded(programme.item.id, programme.on.start) ? "Reminder set · remove" : "Remind me"}
                    </button>
                    <button type="button" disabled={waiting} onClick={() => { const item = programme.item; setProgramme(null); void watch({ kind: "live", item }, listed); }} className="inline-flex items-center gap-2 rounded-full bg-white/15 px-4 py-2 text-sm font-semibold text-white hover:bg-white/30"><Play className="h-4 w-4 fill-current" /> Watch this channel now</button>
                  </div>
                  <p className="mt-3 text-xs text-white/45">A reminder shows on this page a minute before the programme starts, while the player is open.</p>
                </div>
              </div>
            </div>
          )}

          {replay && (
            <div className="absolute inset-0 z-30 overflow-y-auto bg-black/60 p-4 backdrop-blur-sm md:p-8" onClick={(e) => { if (e.target === e.currentTarget) setReplay(null); }} data-testid="catchup-page">
              <div className="relative mx-auto max-w-3xl overflow-hidden rounded-xl border border-white/15 bg-[#00103f] shadow-2xl">
                <div className="h-[3px]" style={{ background: SPECTRUM }} />
                <button type="button" aria-label="Close" onClick={() => setReplay(null)} className="absolute right-3 top-4 grid h-8 w-8 place-items-center rounded-full bg-white/10 text-white hover:bg-white/25" data-testid="button-close-catchup"><X className="h-4 w-4" /></button>
                <div className="flex items-center gap-3 p-5 pr-14">
                  <Picture src={replay.item.image} name={replay.item.name} contain className="h-11 w-16 shrink-0 rounded" />
                  <div className="min-w-0"><h3 className="truncate text-xl font-bold">{replay.item.name}</h3><p className="text-sm text-white/65">Catch up{replay.days > 0 ? ` · the last ${replay.days} days` : ""}</p></div>
                </div>
                {replay.problem && <p className="px-5 pb-5 text-sm text-[#ff9a8f]" role="alert">{replay.problem}</p>}
                {!replay.programmes && <p className="flex items-center gap-2 px-5 pb-5 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Looking up what has been kept…</p>}
                {replay.programmes && !replay.problem && replay.programmes.length === 0 && <p className="px-5 pb-5 text-sm text-white/60">Nothing has been kept for this channel.</p>}
                {replay.programmes && replay.programmes.length > 0 && (
                  <>
                    <div className="flex gap-2 overflow-x-auto px-5 pb-3 [scrollbar-width:thin]" role="tablist" aria-label="Days">
                      {[...new Set(replay.programmes.map((p) => dayName(p.start)))].map((day) => (
                        <button key={day} type="button" role="tab" aria-selected={day === replay.day} onClick={() => setReplay({ ...replay, day })} className={chip(day === replay.day)}>{day}</button>
                      ))}
                    </div>
                    <ul className="divide-y divide-white/10 border-t border-white/10">
                      {replay.programmes.filter((p) => dayName(p.start) === replay.day).map((p) => (
                        <li key={p.start}>
                          <button type="button" disabled={waiting} onClick={() => again(replay.item, p)} className="group flex w-full items-center gap-4 px-5 py-3 text-left hover:bg-white/10" data-testid="button-play-catchup">
                            <span className="num w-36 shrink-0 whitespace-nowrap text-sm text-white/60">{hour(p.start)}–{hour(p.end)}</span>
                            <span className="min-w-0 grow">
                              <span className="block truncate font-semibold">{p.title}{p.end > now && <span className="ml-2 rounded bg-white/15 px-1.5 py-0.5 align-middle text-[10px] font-bold">ON NOW · FROM THE START</span>}</span>
                              {p.description && <span className="mt-0.5 line-clamp-2 text-xs text-white/60">{p.description}</span>}
                            </span>
                            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/15 text-white group-hover:bg-white group-hover:text-[#001a57]"><Play className="h-4 w-4 fill-current" /></span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </div>
          )}

          {current && current.kind !== "live" && (
            <div className="fixed inset-0 z-[100] bg-black" data-testid="theatre">
              <StreamScreen playing={playing} waiting={waiting} title={title} sub={sub} onPrev={step(-1)} onNext={step(1)} bare onProgress={mark} className="h-full w-full !aspect-auto rounded-none"
                overlay={(state) => <>{stage(state)}{cards()}</>} extra={sleepButton} onEnded={ended} onKey={(pressed) => { if (pressed === "e" && current.episode) { setEpisodeList((open) => (open === null ? current.season ?? "" : null)); return true; } if (pressed === "escape" && episodeList !== null) { setEpisodeList(null); return true; } return false; }}
                idle={trouble(outcomes[key(current)]) ? <div className="absolute inset-0 grid place-items-center p-6 text-center text-sm text-[#ff9a8f]" role="alert" data-testid="text-unavailable">This can't be played right now: {trouble(outcomes[key(current)])}.</div> : undefined} />
            </div>
          )}
      </div>
      </div>
    </div>
  );
}
