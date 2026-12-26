import assert from "node:assert/strict";
import { test } from "node:test";
import { recordedSteps } from "../src/recorded-steps.ts";
import { stepsReport } from "../src/steps.ts";
import { addBatch, batch, cli, makeWorld, stage } from "./runner/support.ts";

const stepsIn = (store: string) => recordedSteps(stepsReport(store).assets);

test("steps are in the order the store first recorded them, not in the order of its assets, and queued ones come last", () => {
  const world = makeWorld();
  const add = (name: string, asset: string, stages: ReturnType<typeof stage>[]) => {
    assert.equal(addBatch(world, batch(world, name, [asset], stages)).code, 0);
  };
  const drawn = { params: { files: ["a.png"] } };
  add("first", "oil-lamp", [stage("weld", { label: "Weld the frame", ...drawn })]);
  cli(world, "run");
  add("second", "anvil", [stage("engrave", { gate: "owner", ...drawn })]);
  cli(world, "run");
  add("third", "bellows", [stage("polish", { placement: "cpu", ...drawn })]);
  assert.deepEqual(stepsIn(world.store), [
    { name: "weld", label: "Weld the frame", places: ["local"], asksTheOwner: false },
    { name: "engrave", label: "Engrave", places: ["local"], asksTheOwner: true },
    { name: "polish", label: "Polish", places: ["cpu"], asksTheOwner: false },
  ]);
});

test("a store where nothing ran has no step", () => {
  assert.deepEqual(stepsIn(makeWorld().store), []);
});
