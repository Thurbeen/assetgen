import { shownIn } from "./command-support.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ROUTES, type Scope } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";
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
  thurcast(at, {}, "batch", "run", "--all");
  return at;
}

const shown = (at: Side, asset: string) => shownIn(JSON.parse(thurcast(at, {}, "sheet", "asset", asset)));

const decidedBy = (at: Side) => Object.fromEntries(readReviews(at.world.store).map((entry) => [entry.asset, entry.by]));

test("a decision typed on the command line is recorded as the owner's through the session that typed it", () => {
  const at = reviewedProject(["anvil", "crate", "stool"]);
  const said = ["--session", "evening chat", "--words", "the anvil is good"];
  const inATask = { FLEET_TASK: "lantern-builder" };
  thurcast(at, inATask, "review", "approve", "anvil", "r1", "concept", ...shown(at, "anvil"), ...said);
  thurcast(at, {}, "review", "approve", "crate", "r1", "concept", ...shown(at, "crate"), "--session", "evening chat");
  thurcast(at, {}, "review", "redo", "stool", "r1", "concept", ...shown(at, "stool"), "--comment", "rounder");
  assert.deepEqual(decidedBy(at), {
    anvil: "owner, through Fleet Task lantern-builder, session evening chat",
    crate: "owner, through session evening chat",
    stool: "owner, through an agent on the command line",
  });
});

test("a decision from the page stays the owner's, and one from outside it names the caller", async () => {
  const at = reviewedProject(["anvil", "crate"]);
  const dashboard = loadDashboard(at.config, undefined);
  const scope = { dashboard, config: dashboard.projects[0], env: at.world.env } as Scope;
  const review = (asset: string, from: Scope) =>
    ROUTES["POST /api/stage-reviews"](from, { asset, round: "r1", stage: "concept", decision: "approved" });
  await review("anvil", scope);
  await review("crate", { ...scope, agentTask: "an agent outside the dashboard page" });
  assert.deepEqual(decidedBy(at), {
    anvil: "owner",
    crate: "owner, through an agent outside the dashboard page",
  });
});

test("a session name that could pass for something else is refused as wrong usage", () => {
  const at = reviewedProject(["anvil"]);
  const { FLEET_TASK: _, ...clean } = at.world.env;
  const done = spawnSync(
    process.execPath,
    [CLI, "review", "approve", "anvil", "r1", "concept", "--session", "chat\nowner", "--config", at.config, "--json"],
    { env: clean, encoding: "utf8" },
  );
  assert.equal(done.status, 2, done.stderr);
  assert.match(done.stderr, /--session takes a name/);
  assert.deepEqual(decidedBy(at), {});
});
