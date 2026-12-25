// What the "TV app" page will and will not publish.
import assert from "node:assert/strict";
import test from "node:test";
import { readApk } from "./apk";
import { refusal, type Release } from "./tv-app";

const out = (versionCode: number, versionName: string, signer = "key"): Release =>
  ({ versionCode, versionName, notes: "", size: 1, at: 1, id: "tv.example", signer });
const file = (versionCode: number, versionName: string, signer = "key", id = "tv.example") => ({ id, versionCode, versionName, signer });

test("the first upload and each newer one go out", () => {
  assert.equal(refusal(file(1, "1.0"), []), null);
  assert.equal(refusal(file(3, "1.2"), [out(2, "1.1"), out(1, "1.0")]), null);
});
test("the same or an older version is turned away", () => {
  assert.match(refusal(file(2, "1.1"), [out(2, "1.1"), out(1, "1.0")]) ?? "", /already published/);
  assert.match(refusal(file(1, "1.0"), [out(2, "1.1")]) ?? "", /older than 1\.1 \(build 2\)/);
});
test("a file signed with another key is turned away, as devices would refuse it", () => {
  assert.match(refusal(file(3, "1.2", "other"), [out(2, "1.1")]) ?? "", /different key/);
  assert.match(refusal(file(3, "1.2", "other"), [], "key") ?? "", /different key/);
  assert.equal(refusal(file(3, "1.2"), [], "key"), null);
});
test("another app is turned away", () => {
  assert.match(refusal(file(3, "1.2", "key", "tv.other"), [out(2, "1.1")]) ?? "", /different app/);
});
test("a file that is not an app is turned away", () => {
  assert.throws(() => readApk(Buffer.from("not an app at all, just some words in a file")), /not an Android app file/);
  assert.throws(() => readApk(Buffer.alloc(0)), /not an Android app file/);
});
