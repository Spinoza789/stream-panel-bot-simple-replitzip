// Relays one stream to the owner's browser for the dashboard's stream tester.
//
// The dashboard is served over https and most streaming servers are plain http, which a browser
// will not load from an https page. The gateway fetches the stream the way a player would and
// passes the bytes straight through, including the byte ranges a browser asks for when seeking.
// The address always comes from a ticket the tester issued for a stream it had just opened; the
// browser never supplies one.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable } from "node:stream";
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

export async function relayStream(start: string, req: Request, res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost) {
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
    res.setHeader("Cache-Control", "no-store");
    const body = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on("error", () => res.destroy());
    body.pipe(res);
    return;
  }
  res.status(502).json({ error: "The streaming server kept redirecting." });
}

const PICTURE_BYTES = 6 * 1024 * 1024;

/** Passes on one poster or logo. Anything that is not a picture, is too large or is not on a public host is refused. */
export async function relayPicture(start: string, res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost) {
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
    if (!upstream.ok || !upstream.body || !/^image\/(jpeg|png|webp|gif|avif)$/.test(type) || size > PICTURE_BYTES) {
      await upstream.body?.cancel();
      res.sendStatus(404); return;
    }
    const picture = Buffer.from(await upstream.arrayBuffer());
    if (picture.length > PICTURE_BYTES) { res.sendStatus(404); return; }
    res.status(200);
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(picture);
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
let converting: { stop: () => void } | null = null; // one conversion at a time: it is heavy, and there is one viewer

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
 * paced at its own speed; "sound" keeps the picture as it is and only re-encodes sound the browser cannot play.
 */
export async function relayConverted(start: string, mode: "live" | "film" | "sound", res: Response, allowed: (hostname: string) => Promise<boolean> = publicHost) {
  converting?.stop();
  const abort = new AbortController();
  let ffmpeg: ChildProcess | null = null;
  const session = { stop: () => { abort.abort(); ffmpeg?.kill("SIGKILL"); if (converting === session) converting = null; } };
  converting = session;
  res.on("close", session.stop); // the viewer closed the player: stop pulling and stop converting
  const upstream = await openUpstream(start, abort.signal, allowed);
  if (typeof upstream === "string") { session.stop(); res.status(502).json({ error: upstream }); return; }
  ffmpeg = spawn(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "pipe", "-fflags", "+genpts+discardcorrupt",
    ...(mode === "film" ? ["-re"] : []), "-i", "pipe:0",
    "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    ...(mode === "sound" ? ["-c:v", "copy"] : [
      "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-crf", "23", "-maxrate", "3500k", "-bufsize", "7000k",
      "-vf", "scale=-2:'min(720,ih)'", "-pix_fmt", "yuv420p", "-g", "50"]),
    "-c:a", "aac", "-ac", "2", "-b:a", "128k", "-f", "mpegts", "pipe:1",
  ], { stdio: ["pipe", "pipe", "ignore"] });
  const source = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  let sent = false;
  ffmpeg.on("error", () => { // ffmpeg is not installed on this server
    session.stop();
    if (!res.headersSent) res.status(501).json({ error: "This server cannot convert streams yet: ffmpeg is not installed." }); else res.destroy();
  });
  ffmpeg.on("exit", () => { session.stop(); if (!sent && !res.headersSent) res.status(502).json({ error: "This stream could not be converted." }); else res.end(); });
  source.on("error", () => ffmpeg?.stdin?.destroy());
  ffmpeg.stdin?.on("error", () => source.destroy()); // ffmpeg stopped reading
  source.pipe(ffmpeg.stdin!);
  ffmpeg.stdout?.once("data", (first: Buffer) => {
    sent = true;
    res.status(200);
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "no-store");
    res.write(first);
    ffmpeg!.stdout!.pipe(res);
  });
}
