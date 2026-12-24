// A viewer leaving while a conversion is still starting must never take the server down.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express, { type Response } from "express";

test("closing the player during the sound check does not crash", async () => {
  // A slow sound check holds the conversion in the window between reading the opening and starting ffmpeg.
  const probe = path.join(mkdtempSync(path.join(tmpdir(), "probe-")), "ffprobe");
  writeFileSync(probe, "#!/bin/sh\nexec sleep 2\n");
  chmodSync(probe, 0o755);
  process.env.FFPROBE_PATH = probe;
  const { relayConverted } = await import("./stream-relay");
  // A stream that starts and then stalls, so the conversion is still looking at its opening.
  const source = http.createServer((_req, res) => { res.writeHead(200); res.write(Buffer.alloc(1024)); });
  await new Promise<void>((done) => source.listen(0, "127.0.0.1", done));
  const gateway = http.createServer((_req, res) => {
    void relayConverted(`http://127.0.0.1:${(source.address() as AddressInfo).port}/`, "live", res as unknown as Response, async () => true);
  });
  await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
  const viewer = http.get(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}/`);
  viewer.on("error", () => undefined);
  await new Promise((done) => setTimeout(done, 3500)); // the opening is given 2.5s
  viewer.destroy();
  await new Promise((done) => setTimeout(done, 1000)); // an unhandled stream error fails the test here
  for (const server of [gateway, source]) { server.closeAllConnections(); server.close(); }
  assert.ok(true);
});

test("a recording is passed on at the speed it plays, and leaving part-way does not crash", async () => {
  const { relayStream } = await import("./stream-relay");
  const size = 4_000_000;
  // The server hands the whole recording over at once.
  const source = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "video/mp2t", "Content-Length": String(size) }); res.end(Buffer.alloc(size, 0x47)); });
  await new Promise<void>((done) => source.listen(0, "127.0.0.1", done));
  const app = express();
  // Said to last 40 seconds: 12 seconds' worth goes at once, the rest a little faster than it plays.
  app.get("/", (req, res) => { void relayStream(`http://127.0.0.1:${(source.address() as AddressInfo).port}/`, req, res, async () => true, 40).catch(() => res.destroy()); });
  const gateway = http.createServer(app);
  await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
  let got = 0;
  let type = "";
  const viewer = http.get(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}/`, (res) => { type = `${res.headers["content-type"]} ${res.headers["content-length"] ?? "unsized"}`; res.on("data", (chunk: Buffer) => { got += chunk.length; }); });
  viewer.on("error", () => undefined);
  try {
    await new Promise((done) => setTimeout(done, 1500));
    assert.equal(type, "video/mp2t unsized");
    assert.ok(got >= 1_300_000 && got < 1_800_000, `about 12 to 14 seconds' worth after a second and a half, not all of it: ${got}`);
    viewer.destroy();
    await new Promise((done) => setTimeout(done, 500)); // an unhandled stream error fails the test here
  } finally {
    viewer.destroy();
    for (const server of [gateway, source]) { server.closeAllConnections(); server.close(); }
  }
});
