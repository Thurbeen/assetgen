import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { PROFILE } from "../../core/test-klein/support.ts";
import { batch, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");
const DESIGNS = ["design-1.png", "design-2.png", "design-3.png"];

type Side = { world: World; config: string };

type Status = {
  project: string;
  runner: { working: boolean; gpu_busy: boolean };
  batches: {
    name: string;
    standing: string;
    jobs: { done: number; failed: number; total: number };
    reason?: string;
    next?: string;
  }[];
  running: { batch: string; asset: string; stage: string }[];
  waiting_for_you: { what: string; asset?: string; stage?: string; round?: string; next: string }[];
  failed: { batch: string; asset: string; stage: string; error: string; next: string }[];
  spend: { rentals: string; spent: number; ceiling: number | null; agent_cap: number; machines_up: unknown[] };
};

function thurcast(at: Side, ...args: string[]) {
  const done = spawnSync(process.execPath, [CLI, ...args, "--config", at.config], {
    env: at.world.env,
    encoding: "utf8",
    timeout: 300_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

function statusOf(at: Side): Status {
  const done = thurcast(at, "status", "--json");
  assert.equal(done.code, 0, `${done.stdout}\n${done.stderr}`);
  return JSON.parse(done.stdout);
}

function batchFile(spec: unknown): string {
  const file = join(tempDir("status-batch"), "batch.json");
  writeFileSync(file, JSON.stringify(spec));
  return file;
}

function projectWithRules(): Side {
  const world = makeWorld({ initialised: false });
  const at = { world, config: join(tempDir("status-config"), "dashboard.json") };
  const created = thurcast(
    at,
    "project",
    "create",
    "demo",
    "--name",
    "Demo",
    "--profile",
    "generic",
    "--store",
    world.store,
  );
  assert.equal(created.code, 0, created.stderr);
  const project = join(tempDir("status-project"), "project.json");
  writeFileSync(project, JSON.stringify(PROFILE));
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  config.projects[0].project_config = project;
  writeFileSync(at.config, JSON.stringify(config));
  return at;
}

describe("thurcast status answers what runs, what waits and for whom, what failed and what it cost", () => {
  const at = projectWithRules();

  test("an empty project has nothing queued, nothing waiting and rentals off", () => {
    const status = statusOf(at);
    assert.equal(status.project, "demo");
    assert.deepEqual(status.runner, { working: false, gpu_busy: false });
    assert.deepEqual(status.batches, []);
    assert.deepEqual(status.running, []);
    assert.deepEqual(status.waiting_for_you, []);
    assert.deepEqual(status.failed, []);
    assert.deepEqual(status.spend, {
      rentals: "off",
      spent: 0,
      ceiling: null,
      remaining: null,
      agent_cap: 0,
      machines_up: [],
    });
  });

  test("a queued batch is ready to start and names the command that starts it", () => {
    const previews = batch(
      at.world,
      "previews-kettle",
      [{ id: "kettle", kind: "hero", brief: { prompt: "One kettle", seed: 7 }, params: {} }],
      [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
    );
    assert.equal(thurcast(at, "batch", "add", batchFile(previews), "--json").code, 0);
    assert.deepEqual(statusOf(at).batches, [
      {
        name: "previews-kettle",
        standing: "ready to start",
        jobs: { done: 0, failed: 0, total: 1 },
        next: "thurcast batch run previews-kettle",
      },
    ]);
  });

  test("after its run the previews wait for the person, with the command that decides", () => {
    assert.equal(thurcast(at, "batch", "run", "--json").code, 0);
    const status = statusOf(at);
    assert.deepEqual(status.waiting_for_you, [
      {
        what: "pick a design",
        asset: "kettle",
        stage: "preview",
        round: "r1",
        next: "thurcast gate pick kettle r1 DESIGN",
      },
    ]);
    assert.deepEqual(status.batches, [
      { name: "previews-kettle", standing: "waiting for you", jobs: { done: 1, failed: 0, total: 1 } },
    ]);
  });

  test("a failed stage is listed with its error and the command that tries it again", () => {
    const failing = batch(
      at.world,
      "shapes",
      ["anvil"],
      [stage("concept", { params: { fail: "the model ran out of memory" } })],
    );
    assert.equal(thurcast(at, "batch", "add", batchFile(failing), "--json").code, 0);
    assert.equal(thurcast(at, "batch", "run", "shapes", "--json").code, 1);
    const status = statusOf(at);
    assert.equal(status.failed.length, 1);
    const [failed] = status.failed;
    assert.deepEqual(
      { batch: failed?.batch, asset: failed?.asset, stage: failed?.stage, next: failed?.next },
      { batch: "shapes", asset: "anvil", stage: "concept", next: "thurcast batch run shapes" },
    );
    assert.match(failed?.error ?? "", /the model ran out of memory/);
    const shapes = status.batches.find((each) => each.name === "shapes");
    assert.equal(shapes?.standing, "failed");
    assert.deepEqual(shapes?.jobs, { done: 0, failed: 1, total: 1 });
  });

  test("--text prints the same facts as lines when stdout is not a terminal", () => {
    const done = thurcast(at, "status", "--text");
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /^project demo/);
    assert.match(done.stdout, /waiting for you\s+kettle\s+pick a design: thurcast gate pick kettle r1 DESIGN/);
    assert.match(done.stdout, /failed\s+shapes\s+anvil concept: .*the model ran out of memory/);
    assert.match(done.stdout, /next: thurcast batch run shapes/);
    assert.match(done.stdout, /shapes: 0 of 1 stages done, 1 failed/);
    assert.match(done.stdout, /spend\s+rentals off, \$0\.00 spent, no ceiling, agent cap \$0\.00 per run/);
  });
});
