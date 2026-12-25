import { randomUUID } from "node:crypto";
import { Storage, type File } from "@google-cloud/storage";
import type { Request, Response } from "express";
import { readApk, type Apk } from "./apk";

// The TV app's updates. The owner uploads each new app file on the dashboard's "TV app" page; the site reads
// the version out of the file, keeps it in App Storage and adds a line to the log of versions:
//   <private dir>/tv-app/releases.json     the log, newest first
//   <private dir>/tv-app/FlixFlex-<n>.apk  one file per version
// The app reads /api/tv/version when it opens and fetches /api/tv/app when a newer version is offered.
// Before the page existed the two files were put in App Storage by hand (flixflex.json and an .apk, anywhere
// in the bucket); those are still served while the log is empty.
const sidecar = "http://127.0.0.1:1106";
const storage = new Storage({
  credentials: {
    audience: "replit", subject_token_type: "access_token",
    token_url: `${sidecar}/token`, type: "external_account",
    credential_source: { url: `${sidecar}/credential`, format: { type: "json", subject_token_field_name: "access_token" } },
    universe_domain: "googleapis.com",
  },
  projectId: "replit",
});

export type Release = { versionCode: number; versionName: string; notes: string; size: number; at: number; id: string; signer: string };
const MAX_BYTES = 100 * 1024 * 1024;
export const MAX_NOTES = 400;
class Said extends Error {}

// What is wrong with an uploaded file as the next version, in words for the owner; null when it can go out.
export function refusal(apk: Apk, releases: Release[], earlierSigner = ""): string | null {
  const latest = releases[0];
  const name = (r: { versionName: string; versionCode: number }) => `${r.versionName || "?"} (build ${r.versionCode})`;
  if (latest && apk.id !== latest.id) return "This is a different app from the one published here.";
  const signedBy = latest?.signer || earlierSigner;
  if (signedBy && apk.signer !== signedBy)
    return "This file is signed with a different key from the version already out. Devices would refuse to install it over the old one. Build it with the usual signing key.";
  const same = releases.find(r => r.versionCode === apk.versionCode);
  if (same) return `Version ${name(apk)} is already published. Raise the version number in the app, build it again and upload that.`;
  if (latest && apk.versionCode < latest.versionCode)
    return `This file is version ${name(apk)}, which is older than ${name(latest)} already published. Devices would never be offered it.`;
  return null;
}

function place(name: string) {
  const root = process.env.PRIVATE_OBJECT_DIR?.replace(/^\/|\/$/g, "");
  if (!root || !root.includes("/")) throw new Said("App Storage is not set up on this server.");
  const [bucket, ...prefix] = root.split("/");
  return storage.bucket(bucket).file(`${prefix.join("/")}/tv-app/${name}`);
}

// The log is read at most once a minute for visitors; every change made here replaces the copy at once.
let log: { at: number; releases: Release[]; generation: number } | null = null;
async function releases(fresh = false) {
  if (!fresh && log && Date.now() - log.at < 60_000) return log;
  const file = place("releases.json");
  let found: Release[] = [], generation = 0;
  try {
    generation = Number((await file.getMetadata())[0].generation);
    const [bytes] = await file.bucket.file(file.name, { generation }).download();
    const read = JSON.parse(bytes.toString("utf8")) as unknown;
    if (Array.isArray(read)) found = read.filter((r): r is Release => !!r && Number.isInteger(r.versionCode) && r.versionCode > 0)
      .sort((a, b) => b.versionCode - a.versionCode);
  } catch (error) { if ((error as { code?: number }).code !== 404) throw error; generation = 0; }
  return (log = { at: Date.now(), releases: found, generation });
}
async function keep(next: Release[], generation: number) {
  next.sort((a, b) => b.versionCode - a.versionCode);
  // Only written over the copy that was read, so two changes at once cannot lose one of them.
  await place("releases.json").save(JSON.stringify(next, null, 1), { resumable: false, contentType: "application/json",
    preconditionOpts: { ifGenerationMatch: generation } });
  log = null; found.clear();
  return (await releases(true)).releases;
}
// For visitors: an unreadable log is treated as an empty one, so the files put there by hand still work.
const published = () => releases().then(found => found.releases, () => [] as Release[]);
const shown = (r: Release) => ({ versionCode: r.versionCode, versionName: r.versionName, notes: r.notes, size: r.size, at: r.at });
const uploadPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function listTvApp(req: Request) {
  const { releases: all } = await releases(true);
  const site = `${req.protocol}://${req.get("host")}`;
  return { releases: all.map(shown), download: `${site}/api/tv/app`, byHand: all.length ? false : !!(await newest(".apk").catch(() => null)) };
}

export async function requestTvAppUpload(size: unknown) {
  if (!Number.isInteger(size) || (size as number) < 100_000 || (size as number) > MAX_BYTES) throw new Said("Choose the app file (.apk), up to 100 MB.");
  const uploadId = randomUUID();
  const file = place(`staging/${uploadId}`);
  // Uploads that were started and never published are cleared out the next day.
  void file.bucket.getFiles({ prefix: place("staging/").name, maxResults: 50 }).then(([left]) => Promise.all(left
    .filter(old => Date.now() - Date.parse(String(old.metadata.updated ?? "")) > 24 * 3600_000).map(old => old.delete()))).catch(() => {});
  const response = await fetch(`${sidecar}/object-storage/signed-object-url`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bucket_name: file.bucket.name, object_name: file.name, method: "PUT",
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString() }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("no upload address");
  const { signed_url: uploadURL } = await response.json() as { signed_url?: unknown };
  if (typeof uploadURL !== "string") throw new Error("no upload address");
  return { uploadId, uploadURL };
}

// Reads the uploaded file and says what it is. With publish, it also becomes the version devices are offered.
export async function checkTvApp(uploadId: unknown, notes: unknown, publish: boolean) {
  if (typeof uploadId !== "string" || !uploadPattern.test(uploadId)) throw new Said("Upload the app file again.");
  const source = place(`staging/${uploadId}`);
  const [metadata] = await source.getMetadata().catch(() => { throw new Said("The upload did not finish. Choose the file again."); });
  const size = Number(metadata.size);
  if (!(size > 0 && size <= MAX_BYTES)) throw new Said("The app file must be no larger than 100 MB.");
  // The same stored copy is read and then published, so it cannot be swapped in between.
  const version = source.bucket.file(source.name, { generation: metadata.generation });
  const [bytes] = await version.download({ validation: "crc32c" });
  let apk: Apk;
  try { apk = readApk(bytes); }
  catch (error) { await source.delete().catch(() => {}); throw new Said(error instanceof Error && /^This /.test(error.message) ? error.message : "This is not an Android app file."); }
  const had = await releases(true);
  let earlier = "";
  if (!had.releases.length) {
    // The first upload here is checked against the file that was put in App Storage by hand, if there is one.
    try { const old = await newest(".apk"); if (old) earlier = readApk((await old.download())[0]).signer; } catch { /* nothing to compare with */ }
  }
  const problem = refusal(apk, had.releases, earlier);
  const found = { versionCode: apk.versionCode, versionName: apk.versionName, size, problem, replaces: had.releases[0] ? shown(had.releases[0]) : null };
  if (problem) await source.delete().catch(() => {});
  if (!publish || problem) return { ...found, published: false, releases: had.releases.map(shown) };
  const text = typeof notes === "string" ? notes.trim() : "";
  if (!text || text.length > MAX_NOTES) throw new Said(`Say what changed, in up to ${MAX_NOTES} characters.`);
  const destination = place(`FlixFlex-${apk.versionCode}.apk`);
  await version.copy(destination);
  await destination.setMetadata({ contentType: "application/vnd.android.package-archive", cacheControl: "no-store" });
  const all = await keep([{ versionCode: apk.versionCode, versionName: apk.versionName, notes: text, size, at: Math.floor(Date.now() / 1000),
    id: apk.id, signer: apk.signer }, ...had.releases], had.generation);
  await source.delete().catch(() => {});
  return { ...found, published: true, releases: all.map(shown) };
}

export async function changeTvAppNotes(versionCode: unknown, notes: unknown) {
  const text = typeof notes === "string" ? notes.trim() : "";
  if (!text || text.length > MAX_NOTES) throw new Said(`Say what changed, in up to ${MAX_NOTES} characters.`);
  const had = await releases(true);
  if (!had.releases.some(r => r.versionCode === versionCode)) throw new Said("That version is no longer in the log.");
  return { releases: (await keep(had.releases.map(r => r.versionCode === versionCode ? { ...r, notes: text } : r), had.generation)).map(shown) };
}

// Takes a version back: its file goes and devices are offered the one before it. Copies already installed stay as they are.
export async function withdrawTvApp(versionCode: unknown) {
  const had = await releases(true);
  const gone = had.releases.find(r => r.versionCode === versionCode);
  if (!gone) throw new Said("That version is no longer in the log.");
  const all = await keep(had.releases.filter(r => r !== gone), had.generation);
  await place(`FlixFlex-${gone.versionCode}.apk`).delete().catch(() => {});
  return { releases: all.map(shown) };
}

// Runs one of the owner's changes and answers in plain words when it cannot be done.
export function tvAppAnswer(work: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { res.json(await work(req)); }
    catch (error) {
      if (error instanceof Said) { res.status(400).json({ error: error.message }); return; }
      if ((error as { code?: number }).code === 412) { res.status(409).json({ error: "The log changed while this was being saved. Try again." }); return; }
      req.log?.warn({ problem: error instanceof Error ? error.message : "unknown" }, "tv app storage");
      res.status(503).json({ error: "App Storage is not answering just now. Try again in a moment." });
    }
  };
}

function bucketName() {
  const named = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID || process.env.PRIVATE_OBJECT_DIR?.replace(/^\//, "").split("/")[0];
  if (!named) throw new Error("App Storage is not configured.");
  return named;
}

// Looked up at most once a minute: the files change a few times a year.
const found = new Map<string, { at: number; file: File | null }>();
async function newest(ending: string): Promise<File | null> {
  const had = found.get(ending);
  if (had && Date.now() - had.at < 60_000) return had.file;
  const [files] = await storage.bucket(bucketName()).getFiles({ matchGlob: `**${ending}`, maxResults: 50 });
  const usable = files.filter(file => file.name.toLowerCase().endsWith(ending) && Number(file.metadata.size) > 0);
  usable.sort((a, b) => String(b.metadata.updated ?? "").localeCompare(String(a.metadata.updated ?? "")));
  const file = usable[0] ?? null;
  found.set(ending, { at: Date.now(), file });
  return file;
}

export async function serveTvVersion(req: Request, res: Response) {
  try {
    const latest = (await published())[0];
    if (latest) {
      res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).json({
        versionCode: latest.versionCode, versionName: latest.versionName, notes: latest.notes,
        url: `${req.protocol}://${req.get("host")}/api/tv/app`,
      });
      return;
    }
    const file = await newest("flixflex.json");
    if (!file) { res.status(404).json({ error: "No version has been published." }); return; }
    const [bytes] = await file.download();
    if (bytes.length > 16 * 1024) throw new Error("too large");
    const said = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const versionCode = Number(said.versionCode);
    if (!Number.isInteger(versionCode) || versionCode < 1) throw new Error("no version");
    const given = typeof said.url === "string" ? said.url.trim() : "";
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).json({
      versionCode, versionName: String(said.versionName ?? "").slice(0, 20), notes: String(said.notes ?? "").slice(0, 400),
      url: given || `${req.protocol}://${req.get("host")}/api/tv/app`,
    });
  } catch { res.status(404).json({ error: "No version has been published." }); }
}

// The newest version, or with ?v=<build> one of the earlier ones from the log.
export async function serveTvApp(req: Request, res: Response) {
  try {
    const all = await published();
    const asked = typeof req.query.v === "string" && /^\d{1,9}$/.test(req.query.v) ? Number(req.query.v) : 0;
    const release = asked ? all.find(r => r.versionCode === asked) : all[0];
    if (asked && !release) { res.status(404).json({ error: "That version is not kept here." }); return; }
    const file = release ? place(`FlixFlex-${release.versionCode}.apk`) : await newest(".apk");
    if (release) await file!.getMetadata();
    if (!file) { res.status(404).json({ error: "The app has not been published." }); return; }
    res.set({ "Content-Type": "application/vnd.android.package-archive", "Content-Length": String(file.metadata.size),
      "Content-Disposition": 'attachment; filename="FlixFlex.apk"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    file.createReadStream().on("error", () => res.destroy()).pipe(res);
  } catch { res.status(404).json({ error: "The app has not been published." }); }
}
