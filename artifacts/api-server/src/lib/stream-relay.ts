// Relays one stream to the owner's browser for the dashboard's stream tester.
//
// The dashboard is served over https and most streaming servers are plain http, which a browser
// will not load from an https page. The gateway fetches the stream the way a player would and
// passes the bytes straight through, including the byte ranges a browser asks for when seeking.
// The address always comes from a ticket the tester issued for a stream it had just opened; the
// browser never supplies one.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Request, Response } from "express";

const PLAYER = "VLC/3.0.20 LibVLC/3.0.20"; // streaming servers commonly refuse anything that is not a player
const PASSED_ON = ["content-type", "content-length", "content-range", "accept-ranges"];
const REDIRECTS = 5;

const notPublic = new BlockList();
for (const [network, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) {
  notPublic.addSubnet(network, bits, "ipv4");
}
// IPv4 addresses written the IPv6 way (::ffff:10.0.0.1) are matched by the IPv4 rules above, so they need no rule here.
for (const [network, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]] as const) {
  notPublic.addSubnet(network, bits, "ipv6");
}

/** Only real internet hosts are relayed, never this machine or its private network. */
export async function publicHost(hostname: string): Promise<boolean> {
  const name = hostname.replace(/^\[|\]$/g, "");
  let addresses: { address: string; family: number }[];
  try {
    addresses = isIP(name) ? [{ address: name, family: isIP(name) }] : await lookup(name, { all: true });
  } catch { return false; }
  return addresses.length > 0 && addresses.every(found => !notPublic.check(found.address, found.family === 6 ? "ipv6" : "ipv4"));
}

/**
 * Passes a recording on at about the speed it plays. A server hands over an hour of television in seconds, far
 * more than a browser can hold; sent like this it plays the way a live channel does. A few seconds go at once
 * so the picture starts promptly, and the rest a little faster than it is watched.
 */
async function trickle(body: Readable, res: Response, bytesPerSecond: number) {
  const rate = Math.max(16_000, bytesPerSecond * 1.1);
  const most = rate * 12;
  let allowance = most;
  let last = Date.now();
  const gone = () => res.destroyed || res.writableEnded;
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length;) {
        if (gone()) { body.destroy(); return; }
        const now = Date.now();
        allowance = Math.min(most, allowance + ((now - last) / 1000) * rate); last = now;
        if (allowance < 1) { await new Promise((done) => setTimeout(done, 100)); continue; }
        const part = chunk.subarray(at, at + Math.min(chunk.length - at, Math.ceil(allowance)));
        allowance -= part.length; at += part.length;
        if (!res.write(part)) await new Promise<void>((done) => { const on = () => { res.off("drain", on); res.off("close", on); done(); }; res.on("drain", on); res.on("close", on); });
      }
    }
    if (!gone()) res.end();
  } catch { res.destroy(); }  // the viewer left, or the server stopped sending
}

export async function relayStream(start: string, req: Request, res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost, paced = 0) {
  const stop = new AbortController();
  res.on("close", () => stop.abort()); // the viewer closed the player: stop pulling from the server
  const headers: Record<string, string> = { "User-Agent": PLAYER, Accept: "*/*", "Accept-Encoding": "identity" };
  const range = req.headers.range;
  if (typeof range === "string" && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  let url = start;
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol) || !(await allowed(target.hostname))) {
      res.status(502).json({ error: "That address is not a public streaming server." }); return;
    }
    const upstream = await fetch(url, { redirect: "manual", headers, signal: stop.signal });
    const next = upstream.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(upstream.status) && next) {
      await upstream.body?.cancel();
      url = new URL(next, url).toString();
      continue;
    }
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel();
      res.status(502).json({ error: `The streaming server answered with error ${upstream.status}.` }); return;
    }
    res.status(upstream.status);
    for (const name of PASSED_ON) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("X-Accel-Buffering", "no"); // nothing in between should hold video back to send it in lumps
    const body = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on("error", () => res.destroy());
    const size = Number(upstream.headers.get("content-length") || 0);
    if (paced > 0 && size > 0 && upstream.status === 200) {
      res.removeHeader("Content-Length"); res.removeHeader("Accept-Ranges");
      void trickle(body, res, size / paced);
    } else body.pipe(res);
    return;
  }
  res.status(502).json({ error: "The streaming server kept redirecting." });
}

const PICTURE_BYTES = 6 * 1024 * 1024;

/** Passes on one poster or logo. Anything that is not a picture, is too large or is not on a public host is refused. */
// Pictures already fetched are kept, a few in memory and more on disk, so a poster wall seen before appears at once
// and the server they come from is asked once, not on every visit. Both stores are capped and the oldest go first.
const PICTURE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
const PICTURE_AGE = 30 * 24 * 3600;
const MEMORY_BYTES = 32 * 1024 * 1024;
const SHELF_FILES = 4000;
const shelfDir = () => process.env.STREAM_PICTURE_DIR || path.join(os.tmpdir(), "stream-pictures");
const recent = new Map<string, { type: string; body: Buffer }>();
let recentBytes = 0, shelved = 0, tidying = false;

function remember(name: string, type: string, body: Buffer) {
  const old = recent.get(name);
  if (old) { recentBytes -= old.body.length; recent.delete(name); }
  recent.set(name, { type, body }); recentBytes += body.length;
  for (const [first, held] of recent) { if (recentBytes <= MEMORY_BYTES) break; recent.delete(first); recentBytes -= held.body.length; }
}

async function tidy() {
  if (tidying) return;
  tidying = true;
  try {
    const names = await readdir(shelfDir());
    if (names.length <= SHELF_FILES) return;
    const aged = await Promise.all(names.map(async (name) => ({ name, at: (await stat(path.join(shelfDir(), name)).catch(() => null))?.mtimeMs ?? 0 })));
    aged.sort((a, b) => a.at - b.at);
    for (const each of aged.slice(0, names.length - Math.floor(SHELF_FILES * 0.8))) await unlink(path.join(shelfDir(), each.name)).catch(() => undefined);
  } catch { /* no shelf, nothing to tidy */ } finally { tidying = false; }
}

async function kept(name: string) {
  const held = recent.get(name);
  if (held) { recent.delete(name); recent.set(name, held); return held; }
  try {
    const file = await readFile(path.join(shelfDir(), name));
    const type = PICTURE_TYPES[file[0]];
    if (!type || file.length < 2) return null;
    const found = { type, body: file.subarray(1) };
    remember(name, type, found.body);
    return found;
  } catch { return null; }
}

async function keep(name: string, type: string, body: Buffer) {
  remember(name, type, body);
  try {
    await mkdir(shelfDir(), { recursive: true });
    await writeFile(path.join(shelfDir(), name), Buffer.concat([Buffer.from([PICTURE_TYPES.indexOf(type)]), body]));
    if ((shelved += 1) % 200 === 1) void tidy();
  } catch { /* a disk that cannot be written to only means the picture is fetched again later */ }
}

function sendPicture(res: Response, type: string, body: Buffer) {
  res.status(200);
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", `private, max-age=${PICTURE_AGE}, immutable`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(body);
}

export async function relayPicture(start: string, res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost) {
  const name = createHash("sha256").update(start).digest("hex");
  const had = await kept(name);
  if (had) { sendPicture(res, had.type, had.body); return; }
  const stop = AbortSignal.timeout(15_000);
  let url = start;
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    let target: URL;
    try { target = new URL(url); } catch { res.sendStatus(404); return; }
    if (!["http:", "https:"].includes(target.protocol) || !(await allowed(target.hostname))) { res.sendStatus(404); return; }
    const upstream = await fetch(url, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0", Accept: "image/*" }, signal: stop });
    const next = upstream.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(upstream.status) && next) {
      await upstream.body?.cancel();
      url = new URL(next, url).toString();
      continue;
    }
    const type = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const size = Number(upstream.headers.get("content-length") || 0);
    if (!upstream.ok || !upstream.body || !PICTURE_TYPES.includes(type) || size > PICTURE_BYTES) {
      await upstream.body?.cancel();
      res.sendStatus(404); return;
    }
    const picture = Buffer.from(await upstream.arrayBuffer());
    if (picture.length > PICTURE_BYTES) { res.sendStatus(404); return; }
    sendPicture(res, type, picture);
    void keep(name, type, picture);
    return;
  }
  res.sendStatus(404);
}

// ---- converting a stream the browser cannot decode ------------------------------------------------
//
// Many channels and films are HEVC, which a lot of browsers cannot show. For those the gateway runs the
// stream through ffmpeg and sends H.264 with AAC sound instead. ffmpeg never opens a network address:
// the gateway fetches the stream itself, with the same public-host checks as above, and feeds it in.

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || FFMPEG.replace(/ffmpeg(?=[^/\\]*$)/, "ffprobe");
const OPENING = 512_000; // how much of a channel is looked at before converting it

/**
 * What is wrong with a channel's sound, judged from its opening. Some channels announce a sound track that never
 * arrives ("absent"), and a converter waiting for it never starts; some clock their sound hours away from their
 * picture ("apart"), and the converted sound then freezes after a moment. Anything unclear counts as fine.
 */
function soundTrouble(opening: Buffer): Promise<"" | "absent" | "apart"> {
  return new Promise((resolve) => {
    let out = "";
    const probe = spawn(FFPROBE, ["-v", "error", "-protocol_whitelist", "pipe,fd", "-show_entries", "stream=codec_type,start_time,sample_rate", "-of", "json", "-i", "pipe:0"],
      { stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => probe.kill("SIGKILL"), 6000);
    probe.on("error", () => { clearTimeout(timer); resolve(""); });
    probe.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
    probe.on("close", () => {
      clearTimeout(timer);
      try {
        const streams = (JSON.parse(out) as { streams?: { codec_type?: string; start_time?: string; sample_rate?: string }[] }).streams ?? [];
        const video = streams.find((stream) => stream.codec_type === "video");
        const audio = streams.find((stream) => stream.codec_type === "audio");
        if (!video || !audio) resolve("");
        else if (!Number(audio.sample_rate)) resolve("absent");
        else resolve(Math.abs(Number(audio.start_time) - Number(video.start_time)) > 10 ? "apart" : "");
      } catch { resolve(""); }
    });
    probe.stdin?.on("error", () => undefined);
    probe.stdin?.end(opening);
  });
}
let converting: { stop: () => void } | null = null; // one conversion at a time: it is heavy, and there is one viewer
let lastTrouble = ""; // what ffmpeg said the last time a conversion produced nothing

/** Whether this server can convert at all, and why the last conversion failed: shown to the owner under a stream that would not play. */
export function converterState(): Promise<{ available: boolean; version: string; problem: string }> {
  return new Promise((resolve) => {
    execFile(FFMPEG, ["-hide_banner", "-version"], { timeout: 8000 }, (error, out) => {
      const version = /ffmpeg version (\S+)/.exec(String(out || ""))?.[1] ?? "";
      resolve({ available: !error && Boolean(version), version, problem: lastTrouble });
    });
  });
}

async function openUpstream(start: string, signal: AbortSignal, allowed: (hostname: string) => Promise<boolean>) {
  let url = start;
  for (let hop = 0; hop <= REDIRECTS; hop += 1) {
    const target = new URL(url);
    if (!["http:", "https:"].includes(target.protocol) || !(await allowed(target.hostname))) return "That address is not a public streaming server.";
    const upstream = await fetch(url, { redirect: "manual", headers: { "User-Agent": PLAYER, Accept: "*/*", "Accept-Encoding": "identity" }, signal });
    const next = upstream.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(upstream.status) && next) {
      await upstream.body?.cancel();
      url = new URL(next, url).toString();
      continue;
    }
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel();
      return `The streaming server answered with error ${upstream.status}.`;
    }
    return upstream;
  }
  return "The streaming server kept redirecting.";
}

/**
 * Sends the stream as H.264 + AAC in MPEG-TS. "live" and "film" re-encode the picture (at most 720p), a film
 * paced at its own speed; "sound" keeps the picture as it is and only re-encodes sound the browser cannot play,
 * and "dub" does the same for a film or episode. A film or episode can be started `from` so many seconds in.
 */
export async function relayConverted(start: string, mode: "live" | "film" | "sound" | "dub", res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost, from = 0, voice = 0) {
  const file = mode === "film" || mode === "dub";
  converting?.stop();
  const abort = new AbortController();
  let ffmpeg: ChildProcess | null = null;
  const session = { stop: () => { abort.abort(); ffmpeg?.kill("SIGKILL"); if (converting === session) converting = null; } };
  converting = session;
  res.on("close", session.stop); // the viewer closed the player: stop pulling and stop converting
  const upstream = await openUpstream(start, abort.signal, allowed);
  if (typeof upstream === "string") { session.stop(); res.status(502).json({ error: upstream }); return; }
  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  // Listened for from the start: closing the player aborts this stream at any moment, and an unheard error stops the server.
  source.on("error", () => ffmpeg?.stdin?.destroy());
  // A channel's opening is looked at first, so sound that would stall the conversion is dropped or re-clocked.
  const opening: Buffer[] = [];
  let held = 0;
  if (!file) {
    await new Promise<void>((done) => {
      const take = (chunk: Buffer) => { opening.push(chunk); held += chunk.length; if (held >= OPENING) finish(); };
      const finish = () => { clearTimeout(timer); source.off("data", take); source.off("end", finish); source.off("error", finish); source.pause(); done(); };
      const timer = setTimeout(finish, 2500);
      source.on("data", take); source.once("end", finish); source.once("error", finish);
    });
    if (abort.signal.aborted) return;
  }
  const sound = held ? await soundTrouble(Buffer.concat(opening)) : "";
  if (abort.signal.aborted) return;
  ffmpeg = spawn(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "pipe,fd", "-fflags", "+genpts+discardcorrupt",
    // A file is sent at the speed it plays. To start part-way in, everything before that point is read through at
    // full speed and dropped: the file comes down a pipe, so there is no jumping ahead in it.
    ...(file ? ["-readrate", "1", "-readrate_initial_burst", "8", ...(from > 0 ? ["-ss", String(from)] : [])] : []), "-i", "pipe:0",
    "-map", "0:v:0", ...(sound === "absent" ? ["-an"] : ["-map", `0:a:${file ? voice : 0}?`]), "-sn", "-dn",
    ...(mode === "sound" || mode === "dub" ? ["-c:v", "copy"] : [
      // The lightest settings that still look right: a small server has to decode HEVC and encode this in real time.
      "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "26", "-maxrate", "3000k", "-bufsize", "6000k",
      "-vf", "scale=-2:'min(720,ih)'", "-pix_fmt", "yuv420p", "-g", "50"]),
    // Sound clocked apart from the picture is given new times from its own samples.
    ...(sound === "absent" ? [] : [...(sound === "apart" ? ["-af", "asetpts=N/SR/TB"] : []), "-c:a", "aac", "-ac", "2", "-b:a", "128k"]), "-f", "mpegts", "pipe:1",
  ], { stdio: ["pipe", "pipe", "pipe"] });
  let said = "";
  ffmpeg.stderr?.on("data", (chunk: Buffer) => { said = (said + chunk.toString("utf8")).slice(-600); });
  let sent = false;
  ffmpeg.on("error", () => { // ffmpeg is not installed on this server
    lastTrouble = "ffmpeg could not be started.";
    session.stop();
    if (!res.headersSent) res.status(501).json({ error: "This server cannot convert streams yet: ffmpeg is not installed." }); else res.destroy();
  });
  ffmpeg.on("exit", () => {
    // Its own words, minus any address, for the owner to read.
    if (!sent) lastTrouble = said.replace(/https?:\/\/\S+/g, "[address]").replace(/\s+/g, " ").trim().slice(-300) || "ffmpeg stopped without producing any video.";
    else lastTrouble = "";
    session.stop(); if (!sent && !res.headersSent) res.status(502).json({ error: "This stream could not be converted." }); else res.end(); });
  ffmpeg.stdin?.on("error", () => source.destroy()); // ffmpeg stopped reading
  for (const chunk of opening) ffmpeg.stdin!.write(chunk);
  if (source.readableEnded || source.destroyed) ffmpeg.stdin!.end(); else source.pipe(ffmpeg.stdin!);
  ffmpeg.stdout?.once("data", (first: Buffer) => {
    sent = true;
    res.status(200);
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    res.write(first);
    ffmpeg!.stdout!.pipe(res);
  });
}

// ---- a film's other sound tracks and its subtitles -------------------------------------------------
//
// Browsers show neither for most files, so the gateway reads them out. As with conversion, ffmpeg and
// ffprobe are only ever fed down a pipe by the gateway and never open an address themselves.

const TEXT_SUBTITLES = ["subrip", "ass", "ssa", "mov_text", "webvtt", "text"];
export type Tracks = { audio: { index: number; language: string; title: string }[]; subtitles: { index: number; language: string; title: string }[] };

/** The sound tracks and the subtitles (those written as text) a film or episode carries; empty lists when that cannot be told. */
export async function relayTracks(start: string, res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost) {
  const none: Tracks = { audio: [], subtitles: [] };
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const upstream = await openUpstream(start, abort.signal, allowed);
  if (typeof upstream === "string") { res.json(none); return; }
  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  const found = await new Promise<Tracks>((done) => {
    const probe = spawn(FFPROBE, ["-v", "error", "-protocol_whitelist", "pipe,fd", "-probesize", "8000000", "-analyzeduration", "3000000",
      "-show_entries", "stream=codec_type,codec_name:stream_tags=language,title", "-of", "json", "-i", "pipe:0"], { stdio: ["pipe", "pipe", "ignore"] });
    let said = "";
    const timer = setTimeout(() => probe.kill("SIGKILL"), 6000); // a file that keeps its index at the end cannot be read this way
    source.on("error", () => probe.stdin?.destroy());
    probe.stdin?.on("error", () => undefined); // it stops reading once it has seen enough
    probe.stdout?.on("data", (chunk: Buffer) => { if (said.length < 400_000) said += chunk.toString("utf8"); });
    probe.on("error", () => { clearTimeout(timer); done(none); });
    probe.on("exit", () => {
      clearTimeout(timer);
      try {
        const streams = (JSON.parse(said) as { streams?: { codec_type?: string; codec_name?: string; tags?: { language?: string; title?: string } }[] }).streams ?? [];
        const tidy = (value?: string) => (typeof value === "string" ? value.replace(/[^\p{L}\p{N} .,()&'+-]/gu, "").trim().slice(0, 60) : "");
        const of = (type: string) => streams.filter((each) => each.codec_type === type)
          .map((each, index) => ({ index, language: tidy(each.tags?.language).toLowerCase().slice(0, 8), title: tidy(each.tags?.title), codec: each.codec_name ?? "" }));
        done({ audio: of("audio").slice(0, 16).map(({ codec: _codec, ...track }) => track),
          subtitles: of("subtitle").filter((each) => TEXT_SUBTITLES.includes(each.codec)).slice(0, 60).map(({ codec: _codec, ...track }) => track) });
      } catch { done(none); }
    });
    source.pipe(probe.stdin!);
  });
  abort.abort(); source.destroy();
  if (res.headersSent || res.destroyed) return;
  res.setHeader("Cache-Control", "private, max-age=600");
  res.json(found);
}

/** One subtitle track of a film or episode as WebVTT, sent as it is read out of the file. */
export async function relaySubtitles(start: string, index: number, res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost) {
  const abort = new AbortController();
  let ffmpeg: ChildProcess | null = null;
  res.on("close", () => { abort.abort(); ffmpeg?.kill("SIGKILL"); });
  const upstream = await openUpstream(start, abort.signal, allowed);
  if (typeof upstream === "string") { res.status(502).json({ error: upstream }); return; }
  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  source.on("error", () => ffmpeg?.stdin?.destroy());
  ffmpeg = spawn(FFMPEG, ["-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "pipe,fd", "-i", "pipe:0",
    "-map", `0:s:${index}`, "-vn", "-an", "-dn", "-flush_packets", "1", "-f", "webvtt", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
  let sent = false;
  ffmpeg.on("error", () => { abort.abort(); if (!res.headersSent) res.status(501).json({ error: "This server cannot read subtitles: ffmpeg is not installed." }); else res.destroy(); });
  ffmpeg.on("exit", () => { abort.abort(); source.destroy(); if (!sent && !res.headersSent) res.status(502).json({ error: "The subtitles could not be read." }); else res.end(); });
  ffmpeg.stdin?.on("error", () => source.destroy());
  source.pipe(ffmpeg.stdin!);
  ffmpeg.stdout?.once("data", (first: Buffer) => {
    sent = true;
    res.status(200);
    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("X-Accel-Buffering", "no");
    res.write(first);
    ffmpeg!.stdout!.pipe(res, { end: false });
  });
}
