import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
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
