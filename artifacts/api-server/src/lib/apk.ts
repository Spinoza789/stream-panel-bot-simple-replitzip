import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

// Reads what matters out of an Android app file: which app it is, its version, and who signed it.
// The version is taken from the file itself, so what the site offers can never disagree with what installs.
export type Apk = { id: string; versionCode: number; versionName: string; signer: string };

const VERSION_CODE = 0x0101021b, VERSION_NAME = 0x0101021c;

export function readApk(bytes: Buffer): Apk {
  const directory = centralDirectory(bytes);
  const manifest = entry(bytes, directory, "AndroidManifest.xml");
  if (!manifest) throw new Error("This is not an Android app file.");
  return { ...readManifest(manifest), signer: signer(bytes, directory.offset) };
}

function centralDirectory(bytes: Buffer) {
  // The end record is the last thing in the file, after at most a 64 KB comment.
  for (let at = bytes.length - 22, stop = Math.max(0, bytes.length - 22 - 65535); at >= stop; at--) {
    if (bytes.readUInt32LE(at) !== 0x06054b50) continue;
    const count = bytes.readUInt16LE(at + 10), size = bytes.readUInt32LE(at + 12), offset = bytes.readUInt32LE(at + 16);
    if (offset + size > at) continue;
    return { count, offset, end: offset + size };
  }
  throw new Error("This is not an Android app file.");
}

function entry(bytes: Buffer, directory: { count: number; offset: number; end: number }, wanted: string): Buffer | null {
  let at = directory.offset;
  for (let i = 0; i < directory.count && at + 46 <= directory.end; i++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) break;
    const method = bytes.readUInt16LE(at + 10), packed = bytes.readUInt32LE(at + 20), full = bytes.readUInt32LE(at + 24);
    const name = bytes.readUInt16LE(at + 28), extra = bytes.readUInt16LE(at + 30), comment = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    if (bytes.toString("utf8", at + 46, at + 46 + name) === wanted) {
      if (full > 4 * 1024 * 1024 || bytes.readUInt32LE(local) !== 0x04034b50) throw new Error("This app file is damaged.");
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + packed);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data, { maxOutputLength: 4 * 1024 * 1024 });
      throw new Error("This app file is damaged.");
    }
    at += 46 + name + extra + comment;
  }
  return null;
}

// The manifest is Android's packed XML: a list of words, then the tags that point into it.
function readManifest(xml: Buffer): Omit<Apk, "signer"> {
  if (xml.readUInt16LE(0) !== 0x0003) throw new Error("This app file is damaged.");
  let words: string[] = [], ids: number[] = [];
  for (let at = xml.readUInt16LE(2); at + 8 <= xml.length;) {
    const type = xml.readUInt16LE(at), head = xml.readUInt16LE(at + 2), size = xml.readUInt32LE(at + 4);
    if (size < 8 || at + size > xml.length) break;
    if (type === 0x0001) words = strings(xml.subarray(at, at + size), head);
    else if (type === 0x0180) { ids = []; for (let i = at + head; i + 4 <= at + size; i += 4) ids.push(xml.readUInt32LE(i)); }
    else if (type === 0x0102) {
      const body = at + head;
      if (words[xml.readUInt32LE(body + 4)] !== "manifest") throw new Error("This app file is damaged.");
      const first = body + xml.readUInt16LE(body + 8), each = xml.readUInt16LE(body + 10), count = xml.readUInt16LE(body + 12);
      let id = "", versionCode = 0, versionName = "";
      for (let i = 0; i < count; i++) {
        const a = first + i * each, name = xml.readUInt32LE(a + 4), raw = xml.readInt32LE(a + 8);
        const kind = xml.readUInt8(a + 15), data = xml.readUInt32LE(a + 16);
        const text = () => (kind === 0x03 ? words[data] : raw >= 0 ? words[raw] : String(data)) ?? "";
        if (ids[name] === VERSION_CODE) versionCode = data;
        else if (ids[name] === VERSION_NAME) versionName = text();
        else if (words[name] === "package" && !ids[name]) id = text();
      }
      if (!id || !Number.isInteger(versionCode) || versionCode < 1) throw new Error("This app file has no version.");
      return { id, versionCode, versionName: versionName.slice(0, 20) };
    }
    at += size;
  }
  throw new Error("This app file is damaged.");
}

function strings(pool: Buffer, head: number): string[] {
  const count = pool.readUInt32LE(8), utf8 = (pool.readUInt32LE(16) & 0x100) !== 0, start = pool.readUInt32LE(20);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let at = start + pool.readUInt32LE(head + i * 4);
    if (utf8) {
      at += pool[at] & 0x80 ? 2 : 1;                      // the length in characters, which is not needed
      let length = pool[at++];
      if (length & 0x80) length = ((length & 0x7f) << 8) | pool[at++];
      out.push(pool.toString("utf8", at, at + length));
    } else {
      let length = pool.readUInt16LE(at); at += 2;
      if (length & 0x8000) { length = ((length & 0x7fff) << 16) | pool.readUInt16LE(at); at += 2; }
      out.push(pool.toString("utf16le", at, at + length * 2));
    }
  }
  return out;
}

// The fingerprint of the certificate the file was signed with (signature scheme v2 or v3). Android only
// installs an update signed by the same key as the copy already on the device.
function signer(bytes: Buffer, directory: number): string {
  if (directory < 32 || bytes.toString("latin1", directory - 16, directory) !== "APK Sig Block 42") throw new Error("This app file is not signed.");
  const size = Number(bytes.readBigUInt64LE(directory - 24));
  const end = directory - 24;
  let at = directory - size;
  if (at < 8 || size > 16 * 1024 * 1024) throw new Error("This app file is not signed.");
  while (at + 12 <= end) {
    const length = Number(bytes.readBigUInt64LE(at)), id = bytes.readUInt32LE(at + 8);
    if (length < 4 || at + 8 + length > end) break;
    if (id === 0x7109871a || id === 0xf05368c0) {
      // signers → first signer → signed data → (digests, certificates) → first certificate
      let p = at + 12;
      p += 4;                                             // signers
      p += 4;                                             // first signer
      p += 4;                                             // signed data
      p += 4 + bytes.readUInt32LE(p);                     // digests
      p += 4;                                             // certificates
      const certificate = bytes.readUInt32LE(p);
      if (certificate < 64 || p + 4 + certificate > at + 8 + length) break;
      return createHash("sha256").update(bytes.subarray(p + 4, p + 4 + certificate)).digest("hex");
    }
    at += 8 + length;
  }
  throw new Error("This app file is not signed.");
}
