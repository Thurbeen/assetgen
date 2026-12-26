import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, mock, test } from "node:test";
import { forgetReads, readShared, post } from "../web/requests.ts";

const asked: { url: string; answer: (body: string) => void }[] = [];
const text = async (reading: Promise<Response>) => (await reading).text();
mock.method(globalThis, "fetch", (url: string) => {
  const { promise, resolve } = Promise.withResolvers<Response>();
  asked.push({ url, answer: (body) => resolve(new Response(body)) });
  return promise;
});

afterEach(() => {
  asked.length = 0;
  forgetReads();
});

test("reads of one address share the request in flight, and the next one asks again", async () => {
  const [first, second, other] = [readShared("/api/steps"), readShared("/api/steps"), readShared("/api/board")];
  assert.deepEqual(
    asked.map(({ url }) => url),
    ["/api/steps", "/api/board"],
  );
  asked[0]?.answer("steps");
  asked[1]?.answer("board");
  assert.deepEqual(await Promise.all([first, second, other].map(text)), ["steps", "steps", "board"]);
  const next = readShared("/api/steps");
  asked[2]?.answer("newer steps");
  assert.equal(await text(next), "newer steps");
});

test("a read made after a write does not join a request sent before it", async () => {
  const before = readShared("/api/summary");
  const written = post("/api/decisions", { method: "POST" });
  asked[1]?.answer("recorded");
  await written;
  const after = readShared("/api/summary");
  const alsoAfter = readShared("/api/summary");
  assert.equal(asked.length, 3);
  asked[2]?.answer("new");
  assert.deepEqual(await Promise.all([after, alsoAfter].map(text)), ["new", "new"]);
  asked[0]?.answer("old");
  assert.equal(await text(before), "old");
});

test("a failed read is told to all who share it, and is asked again", async () => {
  const failing = mock.method(globalThis, "fetch", () => Promise.reject(new TypeError("no network")));
  const [first, second] = [readShared("/api/inbox"), readShared("/api/inbox")];
  await assert.rejects(first, /no network/);
  await assert.rejects(second, /no network/);
  await assert.rejects(readShared("/api/inbox"), /no network/);
  assert.equal(failing.mock.callCount(), 2);
});

const ASKS_ON_ITS_OWN: Record<string, [number, string]> = {
  "app.ts": [2, "the icons are read once, and an estimate writes nothing"],
  "capabilities.ts": [1, "keeps its one answer"],
  "pipeline.ts": [1, "a check writes nothing"],
  "requests.ts": [2, "shares the requests of all others"],
  "turntable.ts": [1, "reads a model file"],
  "welcome.ts": [3, "is a page of its own"],
};

test("every request of the page goes through the shared requests, or is listed with its reason", () => {
  const web = join(import.meta.dirname, "..", "web");
  const callsIn = (file: string) => readFileSync(join(web, file), "utf8").match(/\bfetch\(/g)?.length ?? 0;
  const asking = readdirSync(web)
    .filter((file) => file.endsWith(".ts") && callsIn(file) > 0)
    .map((file) => [file, callsIn(file)]);
  assert.deepEqual(
    Object.fromEntries(asking),
    Object.fromEntries(Object.entries(ASKS_ON_ITS_OWN).map(([file, [calls]]) => [file, calls])),
  );
});
