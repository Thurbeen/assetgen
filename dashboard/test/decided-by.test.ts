import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readReviews } from "../../core/src/runner/plan.ts";
import { batch, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");

type Side = { world: World; config: string };

function thurcast(at: Side, env: NodeJS.ProcessEnv, ...args: string[]) {
  const { FLEET_TASK: _, ...clean } = at.world.env;
  const done = spawnSync(process.execPath, [CLI, ...args, "--config", at.config, "--json"], {
    env: { ...clean, ...env },
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(done.status, 0, `${args.join(" ")}\n${done.stdout}\n${done.stderr}`);
  return done.stdout;
}

function reviewedProject(assets: string[]): Side {
  const world = makeWorld({ initialised: false });
  const at = { world, config: join(tempDir("decided-config"), "dashboard.json") };
  thurcast(at, {}, "project", "create", "demo", "--name", "Demo", "--profile", "generic", "--store", world.store);
  const file = join(tempDir("decided-batch"), "batch.json");
  writeFileSync(file, JSON.stringify(batch(world, "concepts", assets, [stage("concept", { gate: "owner" })])));
  thurcast(at, {}, "batch", "add", file);
  thurcast(at, {}, "batch", "run");
  return at;
}

const decidedBy = (at: Side) => Object.fromEntries(readReviews(at.world.store).map((entry) => [entry.asset, entry.by]));

test("a decision typed on the command line is recorded as the owner's through the session that typed it", () => {
  const at = reviewedProject(["anvil", "crate", "stool"]);
  thurcast(at, { FLEET_TASK: "lantern-builder" }, "review", "approve", "anvil", "r1", "concept");
  thurcast(at, {}, "review", "approve", "crate", "r1", "concept", "--session", "evening chat");
  thurcast(at, {}, "review", "redo", "stool", "r1", "concept", "--comment", "rounder");
  assert.deepEqual(decidedBy(at), {
    anvil: "owner, through Fleet Task lantern-builder",
    crate: "owner, through session evening chat",
    stool: "owner, through an agent on the command line",
  });
});
