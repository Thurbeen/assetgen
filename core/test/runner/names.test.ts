import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fleetPublisher } from "../../src/runner/events.ts";
import { recordEvent } from "../../src/runner/journal.ts";
import { GPU_LOCK_NAME, runnerLockName } from "../../src/runner/lock.ts";
import { makeWorld } from "./support.ts";

test("the GPU lock and the store lock carry the current name", () => {
  assert.equal(GPU_LOCK_NAME, "thurcast-gpu");
  assert.match(runnerLockName(makeWorld().store), /^thurcast-runner-[0-9a-f]{64}$/);
});

test("events go to the board named after the project", async () => {
  const world = makeWorld();
  const publish = fleetPublisher({ PATH: `${world.store}/../bin` });
  assert.ok(publish);
  await publish({ type: "thurcast.batch.started", subject: "b1", key: "k", correlation: "b1", data: {} });
  assert.match(readFileSync(world.fleetLog, "utf8"), /--board\tthurcast\t--type\tthurcast\.batch\.started\t/);
});

test("an event the runner records is written under the current name", () => {
  const world = makeWorld();
  recordEvent(world.store, { type: "thurcast.stage.running", subject: "a/b", key: "k", correlation: "c", data: {} });
  const line = JSON.parse(readFileSync(`${world.store}/_pipeline/events.jsonl`, "utf8").trim());
  assert.equal(line.type, "thurcast.stage.running");
});
