import assert from "node:assert/strict";
import { test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { answer } from "./command-support.ts";

test("gate list has the steps in the order they first ran, as Review has", () => {
  const world = makeWorld();
  const drawn = (name: string) => stage(name, { params: { files: ["a.png"] } });
  const asked = (name: string, needs: string[] = []) =>
    stage(name, { gate: "owner", needs, params: { files: ["a.png"] } });
  assert.equal(
    addBatch(world, batch(world, "lamps-1", ["anvil"], [drawn("sketch"), asked("engrave", ["sketch"])])).code,
    0,
  );
  assert.equal(addBatch(world, batch(world, "lamps-2", ["oil-lamp"], [asked("sketch")])).code, 0);
  cli(world, "run");
  const config = join(tempDir("gate-order"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  const gates = answer<{ id: string }[]>({ world, config }, "gate", "list");
  assert.deepEqual(
    gates.map(({ id }) => id),
    ["sketch", "engrave"],
  );
});
