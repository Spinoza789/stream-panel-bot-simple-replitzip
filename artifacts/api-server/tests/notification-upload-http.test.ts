import { strict as assert } from "node:assert";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import {
  getCancelAdminNotificationMutationOptions,
  getCompleteAdminNotificationImageMutationOptions,
  requestAdminNotificationImage,
} from "../../../lib/api-client-react/src/generated/api";
import { setBaseUrl } from "../../../lib/api-client-react/src/custom-fetch";
import { sameOriginJson } from "../src/middlewares/same-origin";

test("notification image upload completes through the same-origin JSON guard", async (t) => {
  const imageId = "12345678-1234-1234-1234-123456789abc";
  const campaignId = "abcdef0123456789";
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  let uploaded = false;
  let finalized = false;
  let cancelled = false;
  let origin = "";
  const app = express();
  // Only the test upload URL bypasses the application JSON guard, just as a
  // signed storage PUT does. No real storage, sessions or Telegram are used.
  app.put("/storage", express.raw({ type: "image/png" }), (req, res) => {
    assert.deepEqual(req.body, image);
    uploaded = true;
    res.sendStatus(200);
  });
  app.use(express.json(), sameOriginJson);
  app.post("/api/admin/notifications/images/upload", (req, res) => {
    assert.deepEqual(req.body, {
      size: image.length,
      contentType: "image/png",
    });
    res.json({ imageId, uploadURL: origin + "/storage" });
  });
  app.post(
    `/api/admin/notifications/images/${imageId}/complete`,
    (req, res) => {
      assert.ok(uploaded, "The storage upload must finish before completion");
      assert.deepEqual(req.body, {});
      finalized = true;
      res.json({ imageId, url: `/api/notification-images/${imageId}` });
    },
  );
  app.post(`/api/admin/notifications/${campaignId}/cancel`, (req, res) => {
    assert.deepEqual(req.body, {});
    cancelled = true;
    res.json({ items: [] });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  setBaseUrl(origin);
  t.after(async () => {
    setBaseUrl(null);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const request = {
    headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" },
  };

  await t.test(
    "the generated image mutations send an accepted completion request",
    async () => {
      const upload = await requestAdminNotificationImage(
        { size: image.length, contentType: "image/png" },
        request,
      );
      const stored = await fetch(upload.uploadURL, {
        method: "PUT",
        body: image,
        headers: { "Content-Type": "image/png" },
      });
      assert.equal(stored.status, 200);
      const complete = getCompleteAdminNotificationImageMutationOptions({
        request,
      }).mutationFn!;
      const result = await complete(
        { imageId: upload.imageId, data: {} },
        undefined as never,
      );
      assert.equal(result.imageId, imageId);
      assert.equal(result.url, `/api/notification-images/${imageId}`);
      assert.ok(finalized);
    },
  );

  await t.test(
    "the generated cancellation mutation also sends JSON",
    async () => {
      const cancel = getCancelAdminNotificationMutationOptions({
        request,
      }).mutationFn!;
      assert.deepEqual(
        await cancel({ campaignId, data: {} }, undefined as never),
        { items: [] },
      );
      assert.ok(cancelled);
    },
  );

  await t.test(
    "foreign origins, missing origins and non-JSON requests remain blocked",
    async () => {
      const route =
        origin + `/api/admin/notifications/images/${imageId}/complete`;
      for (const headers of [
        { "Content-Type": "application/json" },
        {
          "Content-Type": "application/json",
          Origin: "https://foreign.example",
        },
        {
          "Content-Type": "application/json",
          Origin: origin,
          "Sec-Fetch-Site": "cross-site",
        },
        { "Content-Type": "text/plain", Origin: origin },
        { Origin: origin },
      ]) {
        finalized = false;
        const response = await fetch(route, {
          method: "POST",
          headers,
          body: "{}",
        });
        assert.equal(response.status, 403);
        assert.equal(finalized, false);
      }
    },
  );
});
