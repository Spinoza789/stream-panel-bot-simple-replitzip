import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  useListStreamTest, useProbeStreamTest, usePlayStreamTest,
  type StreamTestSource, type StreamTestOpened, type StreamTestItem, type StreamTestResult, type StreamTestListInputKind, type StreamTestCategory,
} from "@workspace/api-client-react";
import { Check, Copy, Download, Film, FlaskConical, Loader2, Play, Radio, Search, Shuffle, Square, Tv } from "lucide-react";
import { StreamScreen, browserTrouble, saveForVlc, type NowPlaying } from "@/components/admin/stream-player";
import { cn } from "@/lib/utils";
import { errorMessage } from "@/lib/format";

type Kind = StreamTestListInputKind;
export type Outcome = StreamTestResult | { failed: string } | "running";

const SECTIONS: { kind: Kind; title: string; all: string; count: "live" | "movies" | "series"; icon: typeof Tv; hint: string }[] = [
  { kind: "live", title: "Live TV", all: "All channels", count: "live", icon: Radio, hint: "Search channels" },
  { kind: "movie", title: "Movies", all: "All movies", count: "movies", icon: Film, hint: "Search movies" },
  { kind: "series", title: "TV Shows", all: "All shows", count: "series", icon: Tv, hint: "Search shows" },
];
const PAGE = 50;
const ghost = "inline-flex items-center gap-1.5 rounded-md border border-white/15 px-2.5 py-1.5 text-xs font-medium text-white/85 hover:bg-white/10 disabled:opacity-40";

/** A short verdict for a list row or the details beside the screen. */
export function Verdict({ outcome, full }: { outcome: Outcome | undefined; full?: boolean }) {
  if (!outcome) return null;
  if (outcome === "running") return <span className="flex items-center gap-1.5 text-xs text-white/55"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Testing…</span>;
  if ("failed" in outcome) return <span className="text-xs text-[#ff8a80]">{outcome.failed}</span>;
  if (!outcome.ok) {
    return <span className="text-xs text-[#ff8a80]" data-testid="text-stream-failed">✕ {outcome.verdict}{outcome.status ? ` (HTTP ${outcome.status})` : ""}{full && outcome.host ? ` · ${outcome.host}` : ""}</span>;
  }
  return (
    <span className="text-xs text-[#5fd39a]" data-testid="text-stream-ok">
      ● Plays · {outcome.format}{outcome.hls ? " (HLS)" : ""}{outcome.tracks ? ` · ${outcome.tracks}` : ""}
      {full && ` · started in ${outcome.firstByteMs} ms${outcome.host ? ` · ${outcome.host}` : ""}`}
    </span>
  );
}

/** The screen with what is on it beside it: name, test result and the ways to watch it elsewhere. */
export function NowShowing({ playing, waiting, title, sub, outcome, onStop, children }: {
  playing: NowPlaying | null; waiting: boolean; title: string; sub?: string; outcome?: Outcome; onStop: () => void; children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!playing) return;
    void navigator.clipboard.writeText(playing.link).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1800); }).catch(() => undefined);
  };
  const notes = playing ? browserTrouble(playing) : [];
  return (
    <div className="grid gap-4 md:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
      <StreamScreen playing={playing} waiting={waiting} />
      <div className="min-w-0">
        <h2 className="truncate text-xl font-medium text-white" data-testid="text-player-title">{title}</h2>
        {sub && <p className="mt-0.5 truncate text-sm text-white/55">{sub}</p>}
        <div className="mt-2"><Verdict outcome={outcome} full /></div>
        {notes.length > 0 && <ul className="mt-2 space-y-1 text-xs text-white/50">{notes.map((note) => <li key={note}>{note}</li>)}</ul>}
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
        {playing && <p className="mt-3 text-xs text-white/40">Playing here uses one connection on the line until you stop it.</p>}
      </div>
    </div>
  );
}

/** The line laid out like a TV guide: sections, categories, the screen, and a numbered list that plays on a click. */
export function StreamGuide({ source, opened }: { source: StreamTestSource; opened: StreamTestOpened }) {
  const list = useListStreamTest();
  const probe = useProbeStreamTest();
  const player = usePlayStreamTest();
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
  const [current, setCurrent] = useState<{ kind: Kind; item: StreamTestItem } | null>(null);
  const [waiting, setWaiting] = useState(false);
  const latest = useRef(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const section = SECTIONS.find((s) => s.kind === kind)!;
  const key = (item: StreamTestItem, of: Kind = kind) => `${of}:${item.id}`;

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
      return found.items;
    } catch (e) {
      if (turn === latest.current) { setProblem(errorMessage(e)); if (!more) setItems([]); }
      return [];
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  };
  useEffect(() => { void fetchItems("live", "", ""); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const show = (of: Kind, within: string, q = "") => {
    setKind(of); setCategory(within); setTyped(q); setAsked(q); setItems([]);
    void fetchItems(of, within, q);
  };
  const search = (e: FormEvent) => { e.preventDefault(); const q = typed.trim().slice(0, 80); setAsked(q); void fetchItems(kind, category, q); };

  const test = async (item: StreamTestItem, of: Kind = kind) => {
    setOutcomes((old) => ({ ...old, [key(item, of)]: "running" }));
    try {
      const result = await probe.mutateAsync({ data: { ...source, kind: of, id: item.id } });
      setOutcomes((old) => ({ ...old, [key(item, of)]: result }));
    } catch (e) {
      setOutcomes((old) => ({ ...old, [key(item, of)]: { failed: errorMessage(e) } }));
    }
  };
  // Playing tests the stream first, so a broken one shows its reason instead of an empty screen.
  const watch = async (item: StreamTestItem) => {
    const of = kind;
    setCurrent({ kind: of, item }); setPlaying(null); setWaiting(true);
    setOutcomes((old) => ({ ...old, [key(item, of)]: "running" }));
    try {
      const result = await player.mutateAsync({ data: { ...source, kind: of, id: item.id } });
      setOutcomes((old) => ({ ...old, [key(item, of)]: result }));
      if (result.ok && result.ticket) setPlaying({ ...result, live: of === "live" });
    } catch (e) {
      setOutcomes((old) => ({ ...old, [key(item, of)]: { failed: errorMessage(e) } }));
    } finally {
      setWaiting(false);
    }
  };
  // Tests run one after another: each one uses a connection on the line for a few seconds.
  const testThese = async (these: StreamTestItem[]) => { const of = kind; setBusy(true); try { for (const item of these) await test(item, of); } finally { setBusy(false); } };
  const testRandom = async () => { const these = await fetchItems(kind, category, "", false, true); setTyped(""); setAsked(""); if (these.length) await testThese(these); };

  const done = items.filter((item) => { const o = outcomes[key(item)]; return o && o !== "running"; });
  const passed = done.filter((item) => { const o = outcomes[key(item)]; return o && o !== "running" && "ok" in o && o.ok; }).length;
  const known = categories[kind];
  const total = totals[kind] ?? opened.counts[section.count];
  const noun = kind === "live" ? "channels" : kind === "movie" ? "movies" : "shows";
  const pill = (on: boolean) => cn("flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-[15px]", on ? "bg-white font-medium text-[#0b1016]" : "text-white/85 hover:bg-white/10");

  return (
    <div className="overflow-hidden rounded-xl bg-[#0b1016] text-white [color-scheme:dark] lg:grid lg:h-[calc(100vh-9rem)] lg:min-h-[640px] lg:grid-cols-[60px_250px_minmax(0,1fr)]" data-testid="stream-guide">
      <nav className="flex gap-1 bg-[#131a23] p-2 lg:flex-col lg:items-center lg:justify-center lg:gap-3" aria-label="Sections">
        <button type="button" title="Search" aria-label="Search" onClick={() => searchBox.current?.focus()} className="grid h-10 w-10 place-items-center rounded-lg text-white/50 hover:bg-white/10 hover:text-white"><Search className="h-5 w-5" /></button>
        {SECTIONS.map((s) => (
          <button key={s.kind} type="button" title={s.title} aria-label={s.title} aria-pressed={kind === s.kind} onClick={() => show(s.kind, "")} data-testid={`tab-kind-${s.kind}`}
            className={cn("grid h-10 w-10 place-items-center rounded-lg", kind === s.kind ? "bg-white/15 text-white" : "text-white/50 hover:bg-white/10 hover:text-white")}><s.icon className="h-5 w-5" /></button>
        ))}
      </nav>

      <aside className="hidden min-h-0 flex-col border-r border-white/5 lg:flex">
        <div className="px-4 pb-2 pt-4">
          <div className="truncate text-[15px] font-medium">{opened.host}</div>
          <div className="text-xs text-white/45" data-testid={`text-count-${kind}`}>{section.title}{total >= 0 ? ` · ${total.toLocaleString()}` : ""}</div>
        </div>
        <div className="min-h-0 grow space-y-0.5 overflow-y-auto px-2 pb-3">
          <button type="button" className={pill(!category)} onClick={() => show(kind, "")} data-testid="button-category-all">{section.all}</button>
          {known?.map((c) => (
            <button key={c.name} type="button" className={pill(category === c.name)} onClick={() => show(kind, c.name)}>
              <span className="truncate">{c.name}</span><span className={cn("num shrink-0 text-xs", category === c.name ? "text-[#0b1016]/60" : "text-white/35")}>{c.count.toLocaleString()}</span>
            </button>
          ))}
          {!known && busy && <p className="flex items-center gap-2 px-3 py-2 text-sm text-white/50"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>}
        </div>
      </aside>

      <div className="flex min-h-0 min-w-0 flex-col p-4">
        <NowShowing playing={playing} waiting={waiting} onStop={() => { setPlaying(null); setCurrent(null); }}
          title={current ? (playing?.name || current.item.name) : `${section.title} on ${opened.host}`}
          sub={current ? [current.item.category, playing?.live ? "Live" : ""].filter(Boolean).join(" · ") : `${total >= 0 ? total.toLocaleString() : "…"} ${noun} · click one to play it`}
          outcome={current ? outcomes[key(current.item, current.kind)] : undefined} />

        <div className="mt-4 flex flex-wrap items-center gap-2 border-b border-white/10 pb-3">
          <select value={category} onChange={(e) => show(kind, e.target.value)} aria-label="Category" className="h-9 min-w-0 max-w-full rounded-md border border-white/15 bg-[#131a23] px-2 text-sm text-white lg:hidden" data-testid={`select-category-${kind}`}>
            <option value="">{section.all}</option>
            {known?.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count.toLocaleString()})</option>)}
          </select>
          <div className="mr-auto min-w-0 text-sm">
            <span className="font-medium text-[#6db3ff]">{category || section.all}</span>
            <span className="text-white/45"> · {random ? `${items.length} picked at random` : `${matched.toLocaleString()} ${asked ? (matched === 1 ? "match" : "matches") : matched === 1 ? noun.slice(0, -1) : noun}`}{done.length > 0 && ` · ${passed} of ${done.length} played`}</span>
          </div>
          <form onSubmit={search} className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/40" />
            <input ref={searchBox} value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={80} placeholder={section.hint} aria-label={section.hint}
              className="h-9 w-52 rounded-md border border-white/15 bg-[#131a23] pl-8 pr-2 text-sm text-white outline-none placeholder:text-white/35 focus:border-[#6db3ff]" data-testid={`input-search-${kind}`} />
          </form>
          <button type="button" className={ghost} disabled={busy} onClick={() => void testRandom()} data-testid={`button-random-${kind}`}><Shuffle className="h-3.5 w-3.5" /> Test 5 at random</button>
          <button type="button" className={ghost} disabled={busy || !items.length} onClick={() => void testThese(items)} data-testid={`button-test-all-${kind}`}><FlaskConical className="h-3.5 w-3.5" /> Test all shown</button>
        </div>

        <div className="min-h-[280px] grow overflow-y-auto lg:min-h-0">
          {problem && <p className="py-4 text-sm text-[#ff8a80]" role="alert">{problem}</p>}
          {busy && !items.length && !problem && <p className="flex items-center gap-2 py-4 text-sm text-white/50"><Loader2 className="h-4 w-4 animate-spin" /> Reading the list from the server…</p>}
          {!busy && !items.length && !problem && <p className="py-4 text-sm text-white/50">Nothing found.</p>}
          <ul>
            {items.map((item, at) => {
              const on = current?.kind === kind && current.item.id === item.id;
              const outcome = outcomes[key(item)];
              return (
                <li key={item.id} className={cn("group flex items-center gap-1 rounded-lg", on ? "bg-white/10" : "hover:bg-white/5")}>
                  <button type="button" onClick={() => void watch(item)} disabled={waiting} className="flex min-w-0 grow items-center gap-3 px-2 py-2.5 text-left" data-testid={`button-play-${kind}-${item.id}`}>
                    <span className={cn("num w-10 shrink-0 text-right text-sm", on ? "text-[#6db3ff]" : "text-white/45")}>{at + 1}</span>
                    <span className="min-w-0 grow">
                      <span className={cn("block truncate text-[15px]", on ? "text-[#6db3ff]" : "text-white/90")}>{item.name}</span>
                      {item.category && !category && <span className="block truncate text-[11px] uppercase tracking-wide text-white/35">{item.category}</span>}
                    </span>
                    {on && <Play className="h-3.5 w-3.5 shrink-0 fill-[#6db3ff] text-[#6db3ff]" />}
                    <span className="hidden max-w-[45%] shrink-0 truncate sm:block"><Verdict outcome={outcome} /></span>
                  </button>
                  <button type="button" onClick={() => void test(item)} disabled={busy || outcome === "running"} title="Test without playing"
                    className={cn(ghost, "mr-2 shrink-0 lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100")} data-testid={`button-test-${kind}-${item.id}`}>Test</button>
                </li>
              );
            })}
          </ul>
          {!random && items.length > 0 && items.length < matched && (
            <button type="button" className={cn(ghost, "my-3")} disabled={busy} onClick={() => void fetchItems(kind, category, asked, true)} data-testid="button-more">
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Show {Math.min(PAGE, matched - items.length)} more
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
