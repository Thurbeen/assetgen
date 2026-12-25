import assert from "node:assert/strict";
import { test } from "node:test";
import { inTheOrderHeld, needsSomeoneFirst } from "../web/run-list.ts";

const run = (chip: "failed" | "running" | "done") => ({ state: "x", steps: [{ chip, stage: "shape" }] });
const named = (id: string, chip: "failed" | "running" | "done") => ({ id, runs: [run(chip)] });
const ids = (groups: { id: string }[]) => groups.map(({ id }) => id);

test("the list leads with failed, and keeps the store's order inside a state", () => {
  const listed = [named("anvil", "done"), named("barrel", "running"), named("crate", "failed"), named("drum", "done")];
  assert.deepEqual(ids(needsSomeoneFirst(listed)), ["crate", "barrel", "anvil", "drum"]);
});

test("while a row is open the rows keep their places, and a new asset goes last", () => {
  const held = ["crate", "barrel", "anvil"];
  const now = needsSomeoneFirst([
    named("anvil", "failed"),
    named("barrel", "done"),
    named("crate", "done"),
    named("egg", "failed"),
  ]);
  assert.deepEqual(ids(inTheOrderHeld(now, held, ({ id }) => id)), ["crate", "barrel", "anvil", "egg"]);
});
