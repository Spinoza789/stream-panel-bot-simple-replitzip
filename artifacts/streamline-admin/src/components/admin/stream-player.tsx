import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { StreamTestPlay } from "@workspace/api-client-react";
import { AlertTriangle, Captions, Check, Loader2, Maximize, Minimize, MonitorPlay, Pause, PictureInPicture2, Play, RotateCcw, RotateCw, SkipBack, SkipForward, Volume1, Volume2, VolumeX } from "lucide-react";
import { cn } from "@/lib/utils";

// paced: a recording this many seconds long, sent at the speed it plays. runtime: how long a film or episode is, when the server says.
// startAt: where the viewer left off, in seconds.
export type NowPlaying = StreamTestPlay & { live: boolean; paced?: number; runtime?: number; startAt?: number };
type Mode = "" | "live" | "film" | "sound" | "dub";

// mpegts.js (Apache-2.0) turns a live MPEG-TS stream into something a browser's <video> can play.
// It is only needed while the player is open, so it is loaded on demand from this site's own files.
type TsPlayer = { attachMediaElement(el: HTMLMediaElement): void; load(): void; play(): Promise<void> | void; destroy(): void; on(event: string, handler: (...args: unknown[]) => void): void };
type TsLibrary = {
  isSupported(): boolean;
  getFeatureList(): { mseLivePlayback: boolean };
  createPlayer(source: { type: string; isLive: boolean; url: string }, config?: Record<string, unknown>): TsPlayer;
  Events: { ERROR: string; MEDIA_INFO: string };
};
let library: Promise<TsLibrary> | null = null;
function loadTsLibrary(): Promise<TsLibrary> {
  library ??= new Promise<TsLibrary>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `${import.meta.env.BASE_URL}vendor/mpegts-1.8.2.js`;
    script.onload = () => {
      const found = (window as unknown as { mpegts?: TsLibrary }).mpegts;
      if (found) resolve(found); else reject(new Error("player library missing"));
    };
    script.onerror = () => { library = null; reject(new Error("player library failed to load")); };
    document.head.append(script);
  });
  return library;
}

// Formats a desktop player handles but browsers usually do not.
const hardSound = (playing: StreamTestPlay) => ["E-AC-3", "AC-3", "DTS"].find((name) => playing.tracks.includes(`${name} audio`));

/**
 * What the server has to convert for a browser to play this: HEVC pictures become H.264 ("live", or "film" for a
 * file); a stream whose only problem is its sound keeps its picture and has the sound re-encoded ("sound" for a
 * live channel, "dub" for a film or episode).
 */
export function conversion(playing: StreamTestPlay & { live?: boolean; paced?: number }): Mode {
  if (playing.tracks.includes("HEVC video") && !browserPlays("HEVC")) return playing.live ? "live" : "film";
  const sound = hardSound(playing);
  if (!sound || browserPlays(sound)) return "";
  return playing.live ? "sound" : playing.paced ? "" : "dub";
}

// What this browser says it can decode. A stream it can play is always played as it is: conversion costs
// the server a lot and loses picture quality, so it is kept for the browsers that need it.
const CODECS: Record<string, string[]> = {
  HEVC: ['video/mp4; codecs="hvc1.1.6.L123.B0"', 'video/mp4; codecs="hev1.1.6.L123.B0"'],
  "E-AC-3": ['audio/mp4; codecs="ec-3"'], "AC-3": ['audio/mp4; codecs="ac-3"'], DTS: ['audio/mp4; codecs="dtsc"'],
};
const asked: Record<string, boolean> = {};
function browserPlays(codec: string) {
  if (!(codec in asked)) {
    try { asked[codec] = typeof MediaSource !== "undefined" && (CODECS[codec] ?? []).some((type) => MediaSource.isTypeSupported(type)); }
    catch { asked[codec] = false; }
  }
  return asked[codec];
}

// Why the server's converter failed, in its own words, for the message under a stream that would not convert.
async function converterTrouble() {
  try {
    const found = await (await fetch("/api/admin/stream-test/converter", { credentials: "include" })).json() as { available?: boolean; version?: string; problem?: string };
    if (!found.available) return "ffmpeg is not installed on the server, or it would not start.";
    return found.problem ? `ffmpeg ${found.version ?? ""} said: ${found.problem}` : "";
  } catch { return ""; }
}

export function browserTrouble(playing: StreamTestPlay & { live?: boolean }) {
  // Only what changes the picture is worth a line: sound converted for the browser plays like any other.
  const mode = conversion(playing);
  return mode === "live" || mode === "film" ? ["The picture is HEVC, which this browser cannot show, so it is being converted on the server: up to 720p."] : [];
}


// A one-entry playlist file: opening it starts the stream in VLC or whichever player handles .m3u files.
export function saveForVlc(playing: StreamTestPlay) {
  const file = new Blob([`#EXTM3U\n#EXTINF:-1,${playing.name.replace(/[\r\n]/g, " ")}\n${playing.link}\n`], { type: "audio/x-mpegurl" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = `${playing.name.replace(/[^\w .()&-]+/g, "_").trim().slice(0, 60) || "stream"}.m3u`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}

const SPECTRUM = "linear-gradient(90deg,#ff9e00,#ff0d55,#9d00d9,#0072ff)";

// ---- a film's sound tracks and subtitles, read out by the server ----
type Track = { index: number; language: string; title: string };
type Tracks = { audio: Track[]; subtitles: Track[] };
type Cue = { start: number; end: number; text: string };
// Files name languages by three-letter codes, some of them older than the ones a browser knows.
const OLD_CODES: Record<string, string> = { fre: "fr", ger: "de", cze: "cs", dut: "nl", gre: "el", chi: "zh", rum: "ro", per: "fa", slo: "sk", ice: "is", mac: "mk", may: "ms", alb: "sq", arm: "hy", baq: "eu", bur: "my", geo: "ka", tib: "bo", wel: "cy" };
function trackName(track: Track, at: number, kind: string) {
  let language = "";
  if (track.language && track.language !== "und") {
    try { language = new Intl.DisplayNames(["en"], { type: "language" }).of(OLD_CODES[track.language] ?? track.language) ?? ""; } catch { language = ""; }
    if (!language || language === track.language) language = track.language.toUpperCase();
  }
  const title = track.title && track.title.toLowerCase() !== language.toLowerCase() ? track.title : "";
  if (title && language && title.toLowerCase().startsWith(language.toLowerCase())) return title; // "English (SDH)" already names its language
  return [language, title].filter(Boolean).join(" · ") || `${kind} ${at + 1}`;
}
const cueTime = (h: string | undefined, m: string, sec: string, ms: string) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(sec) + Number(ms) / 1000;
/** The cues in a piece of WebVTT, and whatever is left over at the end of it that is not yet a whole cue. */
function readCues(text: string): { cues: Cue[]; rest: string } {
  const blocks = text.replace(/\r/g, "").split(/\n{2,}/);
  const rest = blocks.pop() ?? "";
  const cues: Cue[] = [];
  for (const block of blocks) {
    const found = /(?:(\d+):)?(\d\d):(\d\d)[.,](\d{3}) --> (?:(\d+):)?(\d\d):(\d\d)[.,](\d{3})[^\n]*\n([\s\S]+)/.exec(block);
    if (!found) continue;
    const words = found[9].replace(/<[^>]*>/g, "").replace(/\{\\[^}]*\}/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").trim();
    if (words) cues.push({ start: cueTime(found[1], found[2], found[3], found[4]), end: cueTime(found[5], found[6], found[7], found[8]), text: words.slice(0, 400) });
  }
  return { cues, rest };
}
function wantedSubtitles() { try { return localStorage.getItem("stream-player-subtitles") ?? ""; } catch { return ""; } }

function clock(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = Math.floor(seconds % 60);
  return (h ? `${h}:${String(m).padStart(2, "0")}` : String(m)) + ":" + String(s).padStart(2, "0");
}
function storedVolume() {
  try { const kept = Number(localStorage.getItem("stream-player-volume")); return Number.isFinite(kept) && kept > 0 && kept <= 1 ? kept : 1; } catch { return 1; }
}
const control = "grid h-9 w-9 shrink-0 place-items-center rounded-full text-white/90 hover:bg-white/20 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent";

/**
 * The screen of the stream tester: plays whatever it is handed, in place, with its own controls.
 * Keys while it has focus: space play/pause, ←/→ skip 10 seconds, ↑/↓ volume, M mute, F full screen, N/P next and previous.
 */
export function StreamScreen({ playing, waiting, title, sub, onPrev, onNext, idle, className, overlay, onKey, onProblem, onProgress, bare, extra, onEnded }: {
  playing: NowPlaying | null; waiting?: boolean; title?: string; sub?: string; onPrev?: () => void; onNext?: () => void; idle?: ReactNode; className?: string;
  /** Drawn over the picture, inside the frame, so it is still there in full screen: `whole` is full screen, `bar` is whether the controls are showing. */
  overlay?: (state: { whole: boolean; bar: boolean }) => ReactNode;
  /** Keys the page wants first, such as changing channel; true means the key was used. */
  onKey?: (key: string, whole: boolean) => boolean;
  /** Told when the stream turns out not to play, so the page can mark it. */
  onProblem?: (message: string) => void;
  /** Told every so often how far into a film or episode the picture is, and how long it is, in seconds. */
  onProgress?: (at: number, length: number) => void;
  /** No title over the picture: the page draws its own. */
  bare?: boolean;
  /** More buttons for the control bar. */
  extra?: ReactNode;
  /** Told once when a film or episode has played to its end. */
  onEnded?: () => void;
}) {
  // The effect waits for the video element itself, wherever the screen is mounted.
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  const [problem, setProblem] = useState("");
  const [started, setStarted] = useState(false);
  const ticket = playing?.ticket ?? "";
  const [second, setSecond] = useState<{ ticket: string; mode: Mode } | null>(null);
  // A converted film or episode: how far in the server was asked to start. It begins where the viewer left off.
  const [sought, setSought] = useState<{ ticket: string; from: number } | null>(null);
  const from = sought?.ticket === ticket ? sought.from : Math.max(0, Math.floor(playing?.startAt ?? 0));
  const setFrom = (to: number) => setSought({ ticket, from: to });
  const [reach, setReach] = useState<number | null>(null); // the seek bar while it is being dragged
  // The sound track chosen, when the film has more than one: any but the first is played through the server's converter.
  const [spoken, setSpoken] = useState<{ ticket: string; index: number } | null>(null);
  const voice = spoken?.ticket === ticket ? spoken.index : 0;
  const told = useRef(onProblem); told.current = onProblem;
  const mode: Mode = playing ? (second?.ticket === ticket ? second.mode : conversion(playing)) : "";
  // A converted film cannot be wound: it is asked for again from the new place, and the clock carries on from there.
  const rewound = Boolean(playing) && !playing!.live && !playing!.paced && (mode === "film" || mode === "dub");
  useEffect(() => { setReach(null); }, [ticket]);

  useEffect(() => {
    setProblem(""); setStarted(false);
    if (!playing || !ticket || !el) return;
    // Every stream gets two goes. One the browser says it can play goes straight to it, and is converted on the
    // server only if that fails; one it says it cannot play is converted first, and tried as it is if the server fails.
    const again = second?.ticket === ticket;
    const first = conversion(playing);
    const convert = again ? second.mode : first;
    const whole = playing.live ? "live" as const : "film" as const;
    const address = new URL(`/api/admin/stream-test/watch/${ticket}${convert ? `?convert=${convert}${from ? `&from=${Math.floor(from)}` : ""}${voice ? `&audio=${voice}` : ""}` : playing.paced ? `?paced=${Math.round(playing.paced)}` : ""}`, window.location.href).href;
    let closed = false;
    let ts: TsPlayer | null = null;
    let arrived = false; // the stream has been read far enough to know what it carries
    const fail = (message: string, decoding = false, server = false) => {
      if (closed) return;
      if (!again && (decoding || server)) {
        if (convert === whole) { setSecond({ ticket, mode: "" }); return; }
        if (decoding) { setSecond({ ticket, mode: whole }); return; }
      }
      const said = again && (first || convert) ? "This browser could not play the stream itself, and the server could not convert it for it." : message;
      setProblem(said); told.current?.(said);
      if (first || convert) void converterTrouble().then((why) => { if (why && !closed) setProblem(`${said} ${why}`); });
      // Stop pulling a stream that cannot be shown, once the library has finished reporting the error.
      const broken = ts; ts = null;
      window.setTimeout(() => { try { broken?.destroy(); } catch { /* already torn down */ } }, 0);
    };
    const onPlaying = () => setStarted(true);
    const onError = () => fail("This browser could not play the stream.", true);
    el.addEventListener("playing", onPlaying);
    // Nothing on screen after a while almost always means a format the browser cannot decode.
    const patience = window.setTimeout(() => { if (!closed && (el.readyState < 2 || (!el.paused && el.currentTime < 1))) fail("Nothing has started playing. This browser probably cannot decode this stream.", true); }, convert ? 40_000 : 15_000);
    // A channel that sends nothing is off the air: said after a few seconds, without trying to convert what is not there.
    const silence = window.setTimeout(() => { if (!closed && !convert && playing.live && !arrived) fail("No picture is coming from this channel."); }, 6000);
    if (convert || playing.format === "MPEG-TS") {
      loadTsLibrary().then((mpegts) => {
        if (closed) return;
        if (!mpegts.isSupported() || !mpegts.getFeatureList().mseLivePlayback) { fail("This browser cannot play live streams in the page."); return; }
        ts = mpegts.createPlayer({ type: "mpegts", isLive: playing.live || Boolean(convert) || Boolean(playing.paced), url: address }, {
          enableWorker: false, lazyLoad: false, stashInitialSize: 128 * 1024,
          // What has been watched is let go of as it goes; kept, an evening of television fills the browser's memory and playback starts to judder.
          autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 90, autoCleanupMinBackwardDuration: 45,
        });
        // The stream says what it carries as soon as it starts arriving. A channel is handed over without being opened
        // first, so this is where one the browser cannot decode is sent for conversion: at once, not after a failure.
        ts.on(mpegts.Events.MEDIA_INFO, (info) => {
          arrived = true;
          if (closed || again || convert) return;
          const carried = info as { videoCodec?: string; audioCodec?: string };
          const picture = /^(hvc1|hev1)/.test(carried.videoCodec ?? "") && !browserPlays("HEVC");
          const sound = ({ "ac-3": "AC-3", "ec-3": "E-AC-3" } as Record<string, string>)[carried.audioCodec ?? ""];
          if (picture) setSecond({ ticket, mode: whole });
          else if (sound && !browserPlays(sound) && playing.live) setSecond({ ticket, mode: "sound" });
        });
        ts.on(mpegts.Events.ERROR, (kind, detail) => fail(
          kind === "NetworkError" ? (convert ? "The server could not convert this stream for this browser." : playing.live && !arrived ? "No picture is coming from this channel." : "The stream stopped arriving.")
            : `This browser could not play the stream${typeof detail === "string" ? ` (${detail})` : ""}.`, kind === "MediaError", kind === "NetworkError" && Boolean(convert)));
        ts.attachMediaElement(el);
        ts.load();
        void Promise.resolve(ts.play()).catch(() => { /* autoplay refused: the controls still work */ });
      }).catch(() => fail("The in-page player could not be loaded."));
    } else {
      el.addEventListener("error", onError);
      // Picked up where it was left: the browser is asked to move there once it knows the file.
      const resume = playing.startAt && !playing.live ? () => { try { el.currentTime = playing.startAt!; } catch { /* not seekable */ } } : null;
      if (resume) el.addEventListener("loadedmetadata", resume, { once: true });
      el.src = address;
      void el.play().catch(() => { /* autoplay refused, or the format failed and the error event says so */ });
    }
    return () => {
      closed = true;
      window.clearTimeout(patience); window.clearTimeout(silence);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("error", onError);
      try { ts?.destroy(); } catch { /* already torn down */ }
      el.pause(); el.removeAttribute("src"); el.load(); // stops the relay pulling from the server
    };
  }, [ticket, el, second, from, voice]); // eslint-disable-line react-hooks/exhaustive-deps

  const frame = useRef<HTMLDivElement>(null);
  const hide = useRef(0);
  const [paused, setPaused] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const [volume, setVolume] = useState(storedVolume);
  const [muted, setMuted] = useState(false);
  const [whole, setWhole] = useState(false);
  const [shown, setShown] = useState(true);
  const [stalled, setStalled] = useState(false);
  const runtime = rewound && playing?.runtime && playing.runtime > 60 ? playing.runtime : 0;
  const live = !runtime && (Boolean(playing?.live) || !Number.isFinite(length) || length <= 0);
  const at = runtime ? from + time : time;            // where the picture is, in the film's own time
  const span = runtime || length;
  const wind = (to: number) => { if (!el) return; if (runtime) setFrom(Math.max(0, Math.min(runtime - 5, Math.floor(to)))); else el.currentTime = Math.max(0, Math.min(el.duration - 1, to)); };

  useEffect(() => {
    if (!el) return;
    const sync = () => {
      setPaused(el.paused); setTime(el.currentTime); setLength(el.duration); setMuted(el.muted);
      try { setLoaded(el.buffered.length ? el.buffered.end(el.buffered.length - 1) : 0); } catch { setLoaded(0); }
    };
    const wait = () => setStalled(true), go = () => setStalled(false);
    const events = ["play", "pause", "timeupdate", "durationchange", "volumechange", "progress", "loadedmetadata", "emptied"];
    for (const name of events) el.addEventListener(name, sync);
    el.addEventListener("waiting", wait); el.addEventListener("playing", go); el.addEventListener("seeked", go);
    el.volume = volume;
    sync();
    return () => {
      for (const name of events) el.removeEventListener(name, sync);
      el.removeEventListener("waiting", wait); el.removeEventListener("playing", go); el.removeEventListener("seeked", go);
    };
  }, [el]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setTime(0); setLength(0); setLoaded(0); setStalled(false); }, [ticket]);
  useEffect(() => {
    const changed = () => setWhole(document.fullscreenElement === frame.current);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);

  // In full screen the keys must keep working when the button that had the focus goes away, as it does between channels.
  useEffect(() => { if (whole && frame.current && !frame.current.contains(document.activeElement)) frame.current.focus(); });

  // The controls step aside after a few quiet seconds while something is playing.
  const wake = useCallback(() => {
    setShown(true);
    window.clearTimeout(hide.current);
    hide.current = window.setTimeout(() => setShown(false), 3200);
  }, []);
  useEffect(() => () => window.clearTimeout(hide.current), []);

  const toggle = () => { if (!el || !playing) return; if (el.paused) void el.play().catch(() => undefined); else el.pause(); };
  // How far in, reported for the library: every so often while it plays, and when it is paused or left.
  const where = useRef({ at: 0, span: 0, on: false });
  where.current = { at, span: Number.isFinite(span) ? span : 0, on: Boolean(playing) && !playing!.live && !playing!.paced && started && !problem };
  const report = useRef(onProgress); report.current = onProgress;
  useEffect(() => {
    const tell = () => { const now = where.current; if (now.on && now.at > 5) report.current?.(Math.floor(now.at), Math.floor(now.span)); };
    const timer = window.setInterval(() => { if (el && !el.paused) tell(); }, 20_000);
    el?.addEventListener("pause", tell);
    return () => { window.clearInterval(timer); el?.removeEventListener("pause", tell); tell(); };
  }, [ticket, el]);

  // The end of a film or episode, told once: the page may have the next one ready.
  const over = useRef(""); const done = useRef(onEnded); done.current = onEnded;
  useEffect(() => {
    if (!el || !playing || playing.live || playing.paced) return;
    const ended = () => { if (over.current !== ticket) { over.current = ticket; done.current?.(); } };
    el.addEventListener("ended", ended);
    return () => el.removeEventListener("ended", ended);
  }, [ticket, el]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (runtime && started && at >= runtime - 1 && over.current !== ticket) { over.current = ticket; done.current?.(); } }, [at, runtime, started, ticket]);

  // What else the file carries. Asked once the picture is going, so it never holds up the start.
  const file = Boolean(playing) && !playing!.live && !playing!.paced;
  const [tracks, setTracks] = useState<{ ticket: string; found: Tracks } | null>(null);
  const [menu, setMenu] = useState(false);
  const [words, setWords] = useState<{ ticket: string; index: number } | null>(null);   // the subtitles chosen
  const [read, setRead] = useState(0);                                                  // how far into the film they have been read
  const cues = useRef<Cue[]>([]);
  const carried = tracks?.ticket === ticket ? tracks.found : null;
  const subtitle = words?.ticket === ticket ? words.index : -1;
  useEffect(() => { setMenu(false); }, [ticket]);
  useEffect(() => {
    if (!file || !started || !ticket || tracks?.ticket === ticket) return;
    let left = false;
    void fetch(`/api/admin/stream-test/watch/${ticket}?tracks=1`, { credentials: "include" }).then((answer) => answer.json()).then((found: Tracks) => {
      if (left || !Array.isArray(found?.audio) || !Array.isArray(found?.subtitles)) return;
      setTracks({ ticket, found });
      // Subtitles left on last time come on again, in the same language.
      const wanted = wantedSubtitles();
      const same = wanted ? found.subtitles.find((each) => each.language === wanted) : undefined;
      if (same) setWords({ ticket, index: same.index });
    }).catch(() => undefined);
    return () => { left = true; };
  }, [ticket, file, started]); // eslint-disable-line react-hooks/exhaustive-deps
  // The server reads the subtitles out of the file from its beginning, so they arrive in order and are shown as they come.
  useEffect(() => {
    cues.current = []; setRead(0);
    if (subtitle < 0 || !ticket) return;
    const stop = new AbortController();
    void (async () => {
      try {
        const answer = await fetch(`/api/admin/stream-test/watch/${ticket}?subtitles=${subtitle}`, { credentials: "include", signal: stop.signal });
        if (!answer.ok || !answer.body) return;
        const reader = answer.body.getReader(); const decoder = new TextDecoder();
        let kept = "";
        for (;;) {
          const { done: finished, value } = await reader.read();
          const got = readCues(kept + (value ? decoder.decode(value, { stream: true }) : "") + (finished ? "\n\n" : ""));
          kept = got.rest;
          if (got.cues.length) { cues.current = cues.current.concat(got.cues); setRead(got.cues[got.cues.length - 1].end); }
          if (finished) { setRead(Infinity); break; }
        }
      } catch { /* the film was closed, or the subtitles stopped arriving: what was read stays */ }
    })();
    return () => stop.abort();
  }, [ticket, subtitle]);
  const filmAt = rewound ? from + time : time; // a converted film is clocked from where the server started it
  const said = subtitle >= 0 ? cues.current.filter((cue) => cue.start <= filmAt && filmAt < cue.end).slice(-2) : [];
  const chooseWords = (index: number) => {
    setWords(index < 0 ? null : { ticket, index });
    try { localStorage.setItem("stream-player-subtitles", index < 0 ? "" : carried?.subtitles.find((each) => each.index === index)?.language ?? ""); } catch { /* private browsing */ }
  };
  const chooseVoice = (index: number) => {
    if (index === voice || !playing) return;
    // Another sound track comes through the converter, from where the picture is now.
    if (!mode) setSecond({ ticket, mode: "dub" });
    setSought({ ticket, from: Math.max(0, Math.floor(at)) });
    setSpoken({ ticket, index });
  };

  const skip = (by: number) => { if (el && !live) wind(at + (runtime ? by * 3 : by)); }; // a converted film starts again from the new place, so it moves in bigger steps
  const loud = (value: number) => {
    if (!el) return;
    const next = Math.max(0, Math.min(1, value));
    el.volume = next; el.muted = next === 0; setVolume(next || volume);
    try { if (next) localStorage.setItem("stream-player-volume", String(next)); } catch { /* private browsing */ }
  };
  const mute = () => { if (el) el.muted = !el.muted; };
  const fullScreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void frame.current?.requestFullscreen?.().catch(() => undefined);
  };
  const small = () => {
    const doc = document as Document & { pictureInPictureElement?: Element | null; exitPictureInPicture?: () => Promise<void> };
    if (doc.pictureInPictureElement) void doc.exitPictureInPicture?.().catch(() => undefined);
    else void (el as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null)?.requestPictureInPicture?.().catch(() => undefined);
  };
  const keys = (e: KeyboardEvent) => {
    if ((!playing && !onKey) || e.altKey || e.ctrlKey || e.metaKey || (e.target as HTMLElement).tagName === "INPUT") return;
    const key = e.key.toLowerCase();
    if (onKey?.(key, whole)) { e.preventDefault(); wake(); return; }
    const act: Record<string, () => void> = {
      " ": toggle, k: toggle, arrowleft: () => skip(-10), arrowright: () => skip(10), arrowup: () => loud((el?.muted ? 0 : el?.volume ?? 1) + 0.1),
      arrowdown: () => loud((el?.muted ? 0 : el?.volume ?? 1) - 0.1), m: mute, f: fullScreen, n: () => onNext?.(), p: () => onPrev?.(), c: () => { if (carried) setMenu((open) => !open); },
    };
    if (playing && act[key]) { e.preventDefault(); act[key](); wake(); }
  };
  const quiet = muted || volume === 0;
  const busy = waiting || (playing && !problem && (!started || stalled));
  const bar = shown || paused || !started || Boolean(problem) || menu;

  return (
    <div ref={frame} data-player-frame tabIndex={0} onKeyDown={keys} onMouseMove={wake} onMouseLeave={() => { if (!paused) setShown(false); }} onTouchStart={wake}
      className={cn("group/screen relative aspect-video w-full overflow-hidden rounded-xl bg-black outline-none ring-white/60 focus-visible:ring-2", whole && "rounded-none", !bar && playing && "cursor-none", className)} data-testid="stream-screen">
      <video ref={setEl} playsInline onClick={() => { toggle(); wake(); }} onDoubleClick={fullScreen} className={playing ? "h-full w-full bg-black" : "hidden"} data-testid="video-stream" />
      {!playing && !waiting && (idle ?? (
        <div className="absolute inset-0 grid place-items-center text-center text-sm text-white/45">
          <div><MonitorPlay className="mx-auto mb-2 h-8 w-8" />Choose a channel or title to play it here</div>
        </div>
      ))}
      {busy && <div className="pointer-events-none absolute inset-0 grid place-items-center text-white/85"><Loader2 className="h-9 w-9 animate-spin" /></div>}
      {playing && paused && started && !problem && (
        <button type="button" onClick={toggle} aria-label="Play" className="absolute left-1/2 top-1/2 grid h-16 w-16 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-white/20 text-white backdrop-blur hover:bg-white/30">
          <Play className="h-7 w-7 fill-current" />
        </button>
      )}
      {said.length > 0 && (
        <div className={cn("pointer-events-none absolute inset-x-0 z-[5] flex flex-col items-center gap-1 px-6 text-center transition-[bottom] duration-300", bar ? "bottom-24" : "bottom-8")} data-testid="player-subtitles">
          {said.map((cue) => <span key={cue.start} className={cn("max-w-4xl whitespace-pre-line rounded bg-black/70 px-3 py-1 font-medium leading-snug text-white", whole ? "text-3xl" : "text-lg")}>{cue.text}</span>)}
        </div>
      )}
      {overlay?.({ whole, bar })}
      {menu && carried && (
        <div className="absolute bottom-16 right-3 z-30 max-h-[70%] w-64 overflow-y-auto rounded-xl border border-white/15 bg-[#141414]/95 p-2 text-sm text-white shadow-2xl backdrop-blur" data-testid="player-tracks">
          {carried.subtitles.length > 0 && (
            <>
              <div className="px-2 pb-1 pt-1 text-[11px] font-bold uppercase tracking-wider text-white/50">Subtitles</div>
              {[{ index: -1, language: "", title: "" }, ...carried.subtitles].map((each, at_) => (
                <button key={each.index} type="button" onClick={() => chooseWords(each.index)} aria-pressed={subtitle === each.index} data-testid={`player-subtitle-${each.index}`}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/10"><Check className={cn("h-4 w-4 shrink-0", subtitle === each.index ? "opacity-100" : "opacity-0")} /><span className="truncate">{each.index < 0 ? "Off" : trackName(each, at_ - 1, "Subtitles")}</span></button>
              ))}
              {subtitle >= 0 && Number.isFinite(read) && read < filmAt && <p className="px-2 py-1 text-xs text-white/55">Still reading the film's subtitles: up to {clock(read)} so far.</p>}
            </>
          )}
          {carried.audio.length > 1 && (
            <>
              <div className="px-2 pb-1 pt-2 text-[11px] font-bold uppercase tracking-wider text-white/50">Sound</div>
              {carried.audio.map((each, at_) => (
                <button key={each.index} type="button" onClick={() => chooseVoice(each.index)} aria-pressed={voice === each.index} data-testid={`player-audio-${each.index}`}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/10"><Check className={cn("h-4 w-4 shrink-0", voice === each.index ? "opacity-100" : "opacity-0")} /><span className="truncate">{trackName(each, at_, "Track")}</span></button>
              ))}
            </>
          )}
        </div>
      )}
      {playing && (
        <>
          <div className={cn("pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b from-black/75 to-transparent px-4 pb-8 pt-3 transition-opacity duration-300", bar && !bare && !(whole && overlay) ? "opacity-100" : "opacity-0")}>
            <div className="truncate text-sm font-semibold text-white">{title || playing.name}</div>
            {sub && <div className="truncate text-xs text-white/70">{sub}</div>}
          </div>
          <div className={cn("absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-3 pb-2 pt-8 transition-opacity duration-300", bar ? "opacity-100" : "pointer-events-none opacity-0")} data-testid="player-controls">
            {problem && (
              <p className="mb-2 flex items-start gap-2 rounded-md bg-black/70 p-2 text-sm text-[#ff8a80]" role="alert" data-testid="text-player-problem">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{problem}</span>
              </p>
            )}
            {!live && (
              <div className="group/seek relative mx-1 mb-1 h-4">
                <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-full bg-white/25 group-hover/seek:h-1.5">
                  <div className="absolute inset-y-0 left-0 bg-white/30" style={{ width: `${Math.min(100, (((runtime ? from : 0) + loaded) / span) * 100)}%` }} />
                  <div className="absolute inset-y-0 left-0" style={{ width: `${Math.min(100, ((reach ?? at) / span) * 100)}%`, background: SPECTRUM }} />
                </div>
                <input type="range" min={0} max={Math.floor(span)} step={1} value={Math.floor(reach ?? at)} aria-label="Seek" data-testid="player-seek" className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  onChange={(e) => { const to = Number(e.target.value); if (runtime) setReach(to); else wind(to); }}
                  onPointerUp={() => { if (reach !== null) { wind(reach); setReach(null); } }} onKeyUp={() => { if (reach !== null) { wind(reach); setReach(null); } }} onBlur={() => { if (reach !== null) { wind(reach); setReach(null); } }} />
              </div>
            )}
            <div className="flex items-center gap-0.5">
              {onPrev && <button type="button" className={control} onClick={onPrev} title="Previous (P)" aria-label="Previous" data-testid="player-prev"><SkipBack className="h-4 w-4 fill-current" /></button>}
              <button type="button" className={control} onClick={toggle} title={paused ? "Play (space)" : "Pause (space)"} aria-label={paused ? "Play" : "Pause"} data-testid="player-toggle">
                {paused ? <Play className="h-5 w-5 fill-current" /> : <Pause className="h-5 w-5 fill-current" />}
              </button>
              {onNext && <button type="button" className={control} onClick={onNext} title="Next (N)" aria-label="Next" data-testid="player-next"><SkipForward className="h-4 w-4 fill-current" /></button>}
              {!live && (
                <>
                  <button type="button" className={control} onClick={() => skip(-10)} title={runtime ? "Back 30 seconds (←)" : "Back 10 seconds (←)"} aria-label="Back"><RotateCcw className="h-4 w-4" /></button>
                  <button type="button" className={control} onClick={() => skip(10)} title={runtime ? "Forward 30 seconds (→)" : "Forward 10 seconds (→)"} aria-label="Forward"><RotateCw className="h-4 w-4" /></button>
                </>
              )}
              <span className="group/volume flex items-center">
                <button type="button" className={control} onClick={mute} title="Mute (M)" aria-label={quiet ? "Unmute" : "Mute"}>
                  {quiet ? <VolumeX className="h-4 w-4" /> : volume < 0.5 ? <Volume1 className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                </button>
                <input type="range" min={0} max={1} step={0.05} value={quiet ? 0 : volume} onChange={(e) => loud(Number(e.target.value))} aria-label="Volume"
                  className="h-1 w-0 cursor-pointer opacity-0 accent-white transition-all duration-200 focus:w-16 focus:opacity-100 group-hover/volume:w-16 group-hover/volume:opacity-100" />
              </span>
              {live
                ? (playing.live
                  ? <span className="ml-2 flex items-center gap-1.5 rounded bg-[#e4002b] px-1.5 py-0.5 text-[11px] font-bold tracking-wide text-white"><span className="h-1.5 w-1.5 rounded-full bg-white" /> LIVE</span>
                  : <span className="num ml-2 whitespace-nowrap text-xs text-white/85">{clock(time)}</span>)
                : <span className="num ml-2 whitespace-nowrap text-xs text-white/85" data-testid="player-time">{clock(reach ?? at)} / {clock(span)}</span>}
              <span className="grow" />
              {carried && (carried.subtitles.length > 0 || carried.audio.length > 1) && (
                <button type="button" className={cn(control, (menu || subtitle >= 0) && "bg-white/20 text-white")} onClick={() => setMenu(!menu)} aria-expanded={menu} title="Subtitles and sound (C)" aria-label="Subtitles and sound" data-testid="player-tracks-button"><Captions className="h-4 w-4" /></button>
              )}
              {extra}
              {"pictureInPictureEnabled" in document && <button type="button" className={control} onClick={small} title="Picture in picture" aria-label="Picture in picture"><PictureInPicture2 className="h-4 w-4" /></button>}
              <button type="button" className={control} onClick={fullScreen} title="Full screen (F)" aria-label="Full screen" data-testid="player-fullscreen">{whole ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
