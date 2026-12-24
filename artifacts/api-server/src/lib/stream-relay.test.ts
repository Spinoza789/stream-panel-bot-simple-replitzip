// A viewer leaving while a conversion is still starting must never take the server down.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { Response } from "express";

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
