import { useEffect, useState } from "react";
import type { StreamTestPlay } from "@workspace/api-client-react";
import { AlertTriangle, Loader2, MonitorPlay } from "lucide-react";

export type NowPlaying = StreamTestPlay & { live: boolean };

// mpegts.js (Apache-2.0) turns a live MPEG-TS stream into something a browser's <video> can play.
// It is only needed while the player is open, so it is loaded on demand from this site's own files.
type TsPlayer = { attachMediaElement(el: HTMLMediaElement): void; load(): void; play(): Promise<void> | void; destroy(): void; on(event: string, handler: (...args: unknown[]) => void): void };
type TsLibrary = {
  isSupported(): boolean;
  getFeatureList(): { mseLivePlayback: boolean };
  createPlayer(source: { type: string; isLive: boolean; url: string }, config?: Record<string, unknown>): TsPlayer;
  Events: { ERROR: string };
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
export function browserTrouble(playing: StreamTestPlay) {
  const sound = ["E-AC-3", "AC-3", "DTS"].find((name) => playing.tracks.includes(`${name} audio`));
  const notes: string[] = [];
  if (playing.tracks.includes("HEVC video")) notes.push("The picture is HEVC, which only some browsers and devices can show.");
  if (sound) notes.push(`The sound is ${sound}, which most browsers cannot play, so it may be silent here.`);
  if (["MKV", "AVI", "FLV"].includes(playing.format)) notes.push(`${playing.format} files are not made for browsers and may not start.`);
  return notes;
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

/** The screen of the stream tester: plays whatever it is handed, in place, and stops when handed nothing. */
export function StreamScreen({ playing, waiting }: { playing: NowPlaying | null; waiting?: boolean }) {
  // The effect waits for the video element itself, wherever the screen is mounted.
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  const [problem, setProblem] = useState("");
  const [started, setStarted] = useState(false);
  const ticket = playing?.ticket ?? "";

  useEffect(() => {
    setProblem(""); setStarted(false);
    if (!playing || !ticket || !el) return;
    const address = new URL(`/api/admin/stream-test/watch/${ticket}`, window.location.href).href;
    let closed = false;
    let ts: TsPlayer | null = null;
    const fail = (message: string) => {
      if (closed) return;
      setProblem(message);
      // Stop pulling a stream that cannot be shown, once the library has finished reporting the error.
      const broken = ts; ts = null;
      window.setTimeout(() => { try { broken?.destroy(); } catch { /* already torn down */ } }, 0);
    };
    const onPlaying = () => setStarted(true);
    const onError = () => fail("This browser could not play the stream.");
    el.addEventListener("playing", onPlaying);
    // Nothing on screen after a while almost always means a format the browser cannot decode.
    const patience = window.setTimeout(() => { if (!closed && el.readyState < 2) fail("Nothing has started playing. This browser probably cannot decode this stream."); }, 20_000);
    if (playing.format === "MPEG-TS") {
      loadTsLibrary().then((mpegts) => {
        if (closed) return;
        if (!mpegts.isSupported() || !mpegts.getFeatureList().mseLivePlayback) { fail("This browser cannot play live streams in the page."); return; }
        ts = mpegts.createPlayer({ type: "mpegts", isLive: playing.live, url: address }, { enableWorker: false, lazyLoad: false });
        ts.on(mpegts.Events.ERROR, (kind, detail) => fail(
          kind === "MediaError" && playing.tracks.includes("HEVC video") ? "This browser or device cannot show HEVC video."
            : kind === "NetworkError" ? "The stream stopped arriving."
            : `This browser could not play the stream${typeof detail === "string" ? ` (${detail})` : ""}.`));
        ts.attachMediaElement(el);
        ts.load();
        void Promise.resolve(ts.play()).catch(() => { /* autoplay refused: the controls still work */ });
      }).catch(() => fail("The in-page player could not be loaded."));
    } else {
      el.addEventListener("error", onError);
      el.src = address;
      void el.play().catch(() => { /* autoplay refused, or the format failed and the error event says so */ });
    }
    return () => {
      closed = true;
      window.clearTimeout(patience);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("error", onError);
      try { ts?.destroy(); } catch { /* already torn down */ }
      el.pause(); el.removeAttribute("src"); el.load(); // stops the relay pulling from the server
    };
  }, [ticket, el]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
      <video ref={setEl} controls={Boolean(playing)} playsInline className={playing ? "h-full w-full bg-black" : "hidden"} data-testid="video-stream" />
      {!playing && !waiting && (
        <div className="absolute inset-0 grid place-items-center text-center text-sm text-white/45">
          <div><MonitorPlay className="mx-auto mb-2 h-8 w-8" />Choose a channel or title to play it here</div>
        </div>
      )}
      {(waiting || (playing && !started && !problem)) && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-white/80"><Loader2 className="h-7 w-7 animate-spin" /></div>
      )}
      {problem && (
        <p className="absolute inset-x-0 bottom-0 flex items-start gap-2 bg-black/85 p-3 text-sm text-[#ff8a80]" role="alert" data-testid="text-player-problem">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{problem} The stream itself passed its test, so open it in VLC to watch it.</span>
        </p>
      )}
    </div>
  );
}
