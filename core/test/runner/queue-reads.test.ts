import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { addToQueue, readQueue } from "../../src/runner/queue.ts";
import type { Batch, QueueEntry } from "../../src/runner/schema.ts";
import { batch, makeWorld, type World } from "./support.ts";

const STAGES: Batch["stages"] = [{ stage: "picture", worker: "fake", needs: [], params: {}, gate: "owner" }];
const fileOf = ({ store }: World, name: string) => join(store, "_pipeline", "queue", `${name}.json`);
const namesIn = ({ store }: World) =>
  readQueue(store)
    .map((entry) => entry.batch.name)
    .sort();

function worldWith(...names: string[]): World {
  const world = makeWorld();
  for (const name of names) addToQueue(world.store, batch(world, name, ["lantern"], STAGES));
  return world;
}

function change(world: World, name: string, how: (entry: QueueEntry) => object) {
  const file = fileOf(world, name);
  writeFileSync(file, JSON.stringify(how(JSON.parse(readFileSync(file, "utf8")))));
}

function batchesCheckedBy(work: () => unknown): string[] {
  const checked = new Set<string>();
  const parse = JSON.parse;
  const watched = mock.method(JSON, "parse", (text: string) => {
    const value = parse(text);
    if (!value?.batch?.stages) return value;
    const { name, stages } = value.batch;
    Object.defineProperty(value.batch, "stages", {
      enumerable: true,
      get: () => {
        checked.add(name);
        return stages;
      },
    });
    return value;
  });
  try {
    work();
    return [...checked].sort();
  } finally {
    watched.mock.restore();
  }
}

test("only a queue file that changed is checked again", () => {
  const world = worldWith("lantern-1", "kettle-1", "stool-1");
  assert.deepEqual(
    batchesCheckedBy(() => readQueue(world.store)),
    ["kettle-1", "lantern-1", "stool-1"],
  );
  assert.deepEqual(
    batchesCheckedBy(() => readQueue(world.store)),
    [],
  );
  change(world, "kettle-1", (entry) => ({ ...entry, state: "running" }));
  assert.deepEqual(
    batchesCheckedBy(() => readQueue(world.store)),
    ["kettle-1"],
  );
  assert.equal(readQueue(world.store).find((entry) => entry.batch.name === "kettle-1")?.state, "running");
});

test("a file that no longer fits the contract is refused on every read, until it is right again", () => {
  const world = worldWith("lantern-1");
  assert.deepEqual(namesIn(world), ["lantern-1"]);
  const right = readFileSync(fileOf(world, "lantern-1"), "utf8");
  const wrong = right.replace('"queued"', '"dances"');
  assert.notEqual(wrong, right);
  assert.equal(wrong.length, right.length);
  writeFileSync(fileOf(world, "lantern-1"), wrong);
  assert.throws(() => readQueue(world.store), /state/);
  assert.throws(() => readQueue(world.store), /state/);
  writeFileSync(fileOf(world, "lantern-1"), right);
  assert.deepEqual(namesIn(world), ["lantern-1"]);
});

test("an entry belongs to the caller that read it", () => {
  const world = worldWith("lantern-1");
  readQueue(world.store);
  const [mine] = readQueue(world.store);
  assert.ok(mine);
  mine.batch.assets.pop();
  assert.equal(readQueue(world.store)[0]?.batch.assets.length, 1);
});

test("a batch that was taken away is gone, and a new one is read", () => {
  const world = worldWith("lantern-1", "kettle-1");
  readQueue(world.store);
  rmSync(fileOf(world, "lantern-1"));
  addToQueue(world.store, batch(world, "stool-1", ["stool"], STAGES));
  assert.deepEqual(namesIn(world), ["kettle-1", "stool-1"]);
});
