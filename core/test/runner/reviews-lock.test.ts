import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { writeJsonAtomic } from "../../src/runner/files.ts";
import { recordUnlessMoved, withReviewsLocked } from "../../src/runner/reviews-lock.ts";
import { makeWorld } from "./support.ts";

const LOCK = new URL("../../src/runner/reviews-lock.ts", import.meta.url).href;
const PROCESSES = 6;
const WRITES_EACH = 20;
const ADD_ONE_EACH_TIME = `
  import { readFileSync, writeFileSync } from "node:fs";
  import { withReviewsLocked } from "${LOCK}";
  const [store, counter] = process.argv.slice(1);
  for (let write = 0; write < ${WRITES_EACH}; write++)
    withReviewsLocked(store, () => {
      const before = Number(readFileSync(counter, "utf8"));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
      writeFileSync(counter, String(before + 1));
    });
`;

test("many processes that write under the reviews lock lose no write and are not refused", async () => {
  const { store } = makeWorld();
  const counter = join(store, "counter");
  writeFileSync(counter, "0");
  const exitCodeOfOne = () =>
    new Promise<number | null>((ended) => {
      const args = ["--input-type=module", "-e", ADD_ONE_EACH_TIME, store, counter];
      spawn(process.execPath, args, { stdio: "ignore" }).on("close", ended);
    });
  const codes = await Promise.all(Array.from({ length: PROCESSES }, exitCodeOfOne));
  assert.deepEqual(codes, Array(PROCESSES).fill(0));
  assert.equal(readFileSync(counter, "utf8"), String(PROCESSES * WRITES_EACH));
});

test("a decision that was read before another one was written is read again, and both are kept", () => {
  const { store } = makeWorld();
  const reviews = join(store, "_pipeline", "reviews.json");
  const decided = () => (existsSync(reviews) ? (JSON.parse(readFileSync(reviews, "utf8")) as string[]) : []);
  const write = (decisions: string[]) => writeJsonAtomic(reviews, decisions);
  let reads = 0;
  recordUnlessMoved(
    store,
    () => {
      const found = decided();
      if (++reads === 1) withReviewsLocked(store, () => write(["the other"]));
      return found;
    },
    (found) => write([...found, "mine"]),
  );
  assert.deepEqual([reads, decided()], [2, ["the other", "mine"]]);
});

test("a decision that finds a new one each time it reads gives up, and says to try again", () => {
  const { store } = makeWorld();
  const alwaysAnother = () => writeJsonAtomic(join(store, "_pipeline", "reviews.json"), []);
  assert.throws(() => recordUnlessMoved(store, alwaysAnother, () => assert.fail("recorded")), /try again/i);
});

test("a decision is read again when something was drawn for its asset after the read", () => {
  const { store } = makeWorld();
  const manifest = join(store, "anvil", "manifest.json");
  mkdirSync(join(store, "anvil"));
  writeJsonAtomic(manifest, ["picture"]);
  let reads = 0;
  const seen = recordUnlessMoved(
    store,
    () => {
      const found = JSON.parse(readFileSync(manifest, "utf8")) as string[];
      if (++reads === 1) writeJsonAtomic(manifest, ["picture", "a later picture"]);
      return found;
    },
    (found) => found,
    ["anvil"],
  );
  assert.deepEqual([reads, seen], [2, ["picture", "a later picture"]]);
});
