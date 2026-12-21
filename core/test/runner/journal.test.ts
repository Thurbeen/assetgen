import assert from "node:assert/strict";
import { test } from "node:test";
import { readEvents, recordEvent } from "../../src/runner/journal.ts";
import { parseRunnerEvent } from "../../src/documents.ts";
import { makeWorld } from "./support.ts";

const event = (type: string) => ({ type, subject: "anvil/shape", key: "k", correlation: "b1", data: {} });

test("an event an old version logged is read under its current name", () => {
  const world = makeWorld();
  recordEvent(world.store, event("assetgen.stage.running"));
  recordEvent(world.store, event("assetsmith.stage.produced"));
  recordEvent(world.store, event("thurcast.stage.checked"));
  assert.deepEqual(
    readEvents(world.store).map(({ type }) => type),
    ["thurcast.stage.running", "thurcast.stage.produced", "thurcast.stage.checked"],
  );
});

test("an event with an old name is still a valid runner event", () => {
  assert.doesNotThrow(() => parseRunnerEvent(event("assetgen.batch.started"), "test"));
  assert.doesNotThrow(() => parseRunnerEvent(event("assetsmith.batch.started"), "test"));
  assert.doesNotThrow(() => parseRunnerEvent(event("thurcast.batch.started"), "test"));
});
