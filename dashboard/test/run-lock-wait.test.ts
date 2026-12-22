import assert from "node:assert/strict";
import { test } from "node:test";
import { lockWaitOf } from "../src/runs.ts";

test("the run lock wait takes a whole number of milliseconds up to a minute, else the 10 s default", () => {
  const waitFor = (value: string | undefined) => lockWaitOf({ THURCAST_RUN_LOCK_WAIT_MS: value });
  assert.equal(waitFor(undefined), 10_000);
  assert.equal(waitFor("500"), 500);
  assert.equal(waitFor("60000"), 60_000);
  for (const bad of ["-5", "0", "60001", "Infinity", "1e400", "2.5", "soon", ""])
    assert.equal(waitFor(bad), 10_000, bad);
});
