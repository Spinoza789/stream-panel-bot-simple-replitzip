import { createHash, randomUUID } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import type { Request, Response } from "express";

const sidecar = "http://127.0.0.1:1106";
const storage = new Storage({
  credentials: {
    audience: "replit", subject_token_type: "access_token",
    token_url: `${sidecar}/token`, type: "external_account",
    credential_source: { url: `${sidecar}/credential`, format: { type: "json", subject_token_field_name: "access_token" } },
    universe_domain: "googleapis.com",
  },
  // These APIs address buckets by name; a nonempty value prevents ADC project
  // discovery, which is not available through Replit's storage sidecar.
  projectId: "replit",
});
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const maxBytes = 8 * 1024 * 1024;

function object(id: string, actor?: string) {
  if (!idPattern.test(id)) throw new Error("Invalid image identifier.");
  const root = process.env.PRIVATE_OBJECT_DIR?.replace(/^\/|\/$/g, "");
  if (!root || !root.includes("/")) throw new Error("App Storage is not configured.");
  const [bucket, ...prefix] = root.split("/");
  const folder = actor ? `notification-staging/${createHash("sha256").update(actor).digest("hex")}` : "notification-images";
  return storage.bucket(bucket).file(`${prefix.join("/")}/${folder}/${id}`);
}

export async function requestNotificationUpload(actor: string) {
  const imageId = randomUUID();
  const file = object(imageId, actor);
  const response = await fetch(`${sidecar}/object-storage/signed-object-url`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bucket_name: file.bucket.name, object_name: file.name, method: "PUT",
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString() }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Could not prepare the image upload.");
  const { signed_url: uploadURL } = await response.json() as { signed_url?: unknown };
  if (typeof uploadURL !== "string") throw new Error("Invalid upload response.");
  return { imageId, uploadURL };
}

export async function completeNotificationUpload(actor: string, imageId: string) {
  const source = object(imageId, actor);
  const [metadata] = await source.getMetadata();
  const size = Number(metadata.size);
  if (!(size > 0 && size <= maxBytes)) throw new Error("Images must be no larger than 8 MB.");
  const generation = metadata.generation;
  // Read and copy the same immutable generation: a PUT cannot race validation.
  const version = source.bucket.file(source.name, { generation });
  const [bytes] = await version.download({ validation: "crc32c" });
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!png && !jpeg) throw new Error("Choose a JPEG or PNG image.");
  const destination = object(imageId);
  await version.copy(destination, { preconditionOpts: { ifGenerationMatch: 0 } });
  await destination.setMetadata({ contentType: png ? "image/png" : "image/jpeg",
    cacheControl: "public, max-age=86400", metadata: { notificationImage: "ready" } });
  await source.delete({ ifGenerationMatch: Number(generation) }).catch(() => {});
  return { imageId, url: `/api/notification-images/${imageId}` };
}

export async function requireNotificationImage(imageId: string) {
  const [metadata] = await object(imageId).getMetadata();
  if (metadata.metadata?.notificationImage !== "ready") throw new Error("Image upload is not complete.");
}

export async function serveNotificationImage(req: Request, res: Response) {
  try {
    const imageId = String(req.params.imageId);
    await requireNotificationImage(imageId);
    const file = object(imageId);
    const [metadata] = await file.getMetadata();
    res.set({ "Content-Type": metadata.contentType || "application/octet-stream",
      "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
    file.createReadStream().on("error", () => res.destroy()).pipe(res);
  } catch { res.status(404).json({ error: "Image not found." }); }
}
