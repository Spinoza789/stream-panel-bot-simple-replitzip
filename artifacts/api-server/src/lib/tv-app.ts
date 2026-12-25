import { Storage, type File } from "@google-cloud/storage";
import type { Request, Response } from "express";

// The TV app's updates. Two files are kept in App Storage (uploaded by hand, anywhere in the bucket):
//   flixflex.json   { "versionCode": 2, "versionName": "1.1", "url": "", "notes": "What is new" }
//   FlixFlex-*.apk  the app itself; the newest upload is the one that is served
// The app reads /api/tv/version when it opens and fetches /api/tv/app when a newer version is offered.
// An empty "url" in the file is filled in with this site's own /api/tv/app.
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

export async function serveTvApp(_req: Request, res: Response) {
  try {
    const file = await newest(".apk");
    if (!file) { res.status(404).json({ error: "The app has not been published." }); return; }
    res.set({ "Content-Type": "application/vnd.android.package-archive", "Content-Length": String(file.metadata.size),
      "Content-Disposition": 'attachment; filename="FlixFlex.apk"', "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    file.createReadStream().on("error", () => res.destroy()).pipe(res);
  } catch { res.status(404).json({ error: "The app has not been published." }); }
}
