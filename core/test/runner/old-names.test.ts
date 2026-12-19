import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { test } from "node:test";
import { fleetPublisher } from "../../src/runner/events.ts";
import { readEvents, recordEvent } from "../../src/runner/journal.ts";
import { GPU_LOCK_NAME, runnerLockName, tryLock } from "../../src/runner/lock.ts";
import { makeWorld } from "./support.ts";
import { readFileSync } from "node:fs";

test("a process holding the previous release's GPU lock blocks the default GPU lock", async () => {
  const old = await tryLock("assetgen-gpu", "old runner");
  assert.ok("release" in old);
  try {
    assert.ok("heldBy" in (await tryLock(GPU_LOCK_NAME, "new runner")));
  } finally {
    await old.release();
  }
});

test("a process holding the previous release's store lock blocks the store lock", async () => {
  const world = makeWorld();
  const digest = createHash("sha256").update(realpathSync(world.store)).digest("hex");
  const old = await tryLock(`assetgen-runner-${digest}`, "old runner");
  assert.ok("release" in old);
  try {
    assert.ok("heldBy" in (await tryLock(runnerLockName(world.store), "new runner")));
  } finally {
    await old.release();
  }
});

test("events go to the board the previous release published to", async () => {
  const world = makeWorld();
  const publish = fleetPublisher({ PATH: `${world.store}/../bin` });
  assert.ok(publish);
  await publish({ type: "assetsmith.stage.running", subject: "a/b", key: "k", correlation: "c", data: {} });
  assert.match(readFileSync(world.fleetLog, "utf8"), /--board\tassetgen\t/);
});

test("an event the runner records is written under the name the previous release reads", () => {
  const world = makeWorld();
  recordEvent(world.store, { type: "assetsmith.stage.running", subject: "a/b", key: "k", correlation: "c", data: {} });
  const line = JSON.parse(readFileSync(`${world.store}/_pipeline/events.jsonl`, "utf8").trim());
  assert.equal(line.type, "assetgen.stage.running");
  assert.equal(readEvents(world.store)[0]?.type, "assetsmith.stage.running");
});

test("an event published to Fleet carries the name the previous release subscribers match", async () => {
  const world = makeWorld();
  const publish = fleetPublisher({ PATH: `${world.store}/../bin` });
  assert.ok(publish);
  await publish({ type: "assetsmith.batch.started", subject: "b1", key: "k", correlation: "b1", data: {} });
  assert.match(readFileSync(world.fleetLog, "utf8"), /--type\tassetgen\.batch\.started\t/);
});
