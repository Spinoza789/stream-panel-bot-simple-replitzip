// A viewer leaving while a conversion is still starting must never take the server down.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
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

test("a picture is fetched from its server once and kept", async () => {
  process.env.STREAM_PICTURE_DIR = mkdtempSync(path.join(tmpdir(), "pictures-"));
  const { relayPicture } = await import("./stream-relay");
  let asked = 0;
  const source = http.createServer((req, res) => {
    asked += 1;
    if (req.url === "/page") { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<p>not a picture</p>"); return; }
    res.writeHead(200, { "Content-Type": "image/png" }); res.end(Buffer.from("a small picture"));
  });
  await new Promise<void>((done) => source.listen(0, "127.0.0.1", done));
  const from = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
  const app = express();
  app.get("/", (req, res) => { void relayPicture(String(req.query.u), res, async () => true).catch(() => res.sendStatus(502)); });
  const gateway = http.createServer(app);
  await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
  const get = (address: string) => fetch(`http://127.0.0.1:${(gateway.address() as AddressInfo).port}/?u=${encodeURIComponent(address)}`);
  try {
    for (let visit = 0; visit < 3; visit += 1) {
      const got = await get(`${from}/poster.png`);
      assert.equal(got.status, 200);
      assert.equal(got.headers.get("content-type"), "image/png");
      assert.match(got.headers.get("cache-control") ?? "", /max-age=2592000, immutable/);
      assert.equal(await got.text(), "a small picture");
    }
    assert.equal(asked, 1, "the second and third visits never reach the picture's server");
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(readdirSync(process.env.STREAM_PICTURE_DIR).length, 1, "and a copy is on disk for after a restart");
    assert.equal((await get(`${from}/page`)).status, 404);
    assert.equal((await get(`${from}/page`)).status, 404);
    assert.equal(asked, 3, "something that is not a picture is never kept");
  } finally {
    for (const server of [gateway, source]) { server.closeAllConnections(); server.close(); }
  }
});
