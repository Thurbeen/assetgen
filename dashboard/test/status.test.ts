import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pipelineOf, savePipeline } from "../../core/src/pipeline.ts";
import { PROFILE } from "../../core/test-klein/support.ts";
import {
  batch,
  cliStart,
  cliStartWith,
  makeWorld,
  stage,
  tempDir,
  until,
  type World,
} from "../../core/test/runner/support.ts";
import {
  enabled,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { addBatch, cli as coreCli } from "../../core/test/runner/support.ts";
import { FAKE_QUADWILD, retopoBatch } from "../../core/test/stages/retopo-batch.ts";
import { type Status, statusLines } from "../src/status.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");
const DESIGNS = ["design-1.png", "design-2.png", "design-3.png"];

type Side = { world: World; config: string };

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

function linesOf(at: Side): string {
  const done = thurcast(at, "status", "--text");
  assert.equal(done.code, 0, `${done.stdout}\n${done.stderr}`);
  return done.stdout;
}

function queue(at: Side, spec: unknown) {
  const file = join(tempDir("status-batch"), "batch.json");
  writeFileSync(file, JSON.stringify(spec));
  const added = thurcast(at, "batch", "add", file, "--json");
  assert.equal(added.code, 0, added.stderr);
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

const standingOf = (status: Status, name: string) => status.batches.find((each) => each.name === name);

describe("thurcast status answers what runs, what waits and for whom, what failed and what it cost", () => {
  const at = projectWithRules();

  test("an empty project has nothing queued, nothing waiting and rentals off", () => {
    const status = statusOf(at);
    assert.equal(status.project, "demo");
    assert.deepEqual(status.problems, []);
    assert.deepEqual(status.runner, { working: false, gpu_busy: false });
    assert.deepEqual(status.batches, []);
    assert.deepEqual(status.running, []);
    assert.deepEqual(status.waiting, []);
    assert.deepEqual(status.failed, []);
    assert.deepEqual(status.spend, {
      rentals: "off",
      spent: 0,
      ceiling: null,
      remaining: null,
      agent_cap: 0,
      grant: null,
      machines_up: [],
      unreadable_records: 0,
    });
    assert.match(linesOf(at), /nothing\s+runs, waits or failed/);
  });

  test("a queued batch is ready to start and names the command that starts it", () => {
    queue(
      at,
      batch(
        at.world,
        "previews-kettle",
        [{ id: "kettle", kind: "hero", brief: { prompt: "One kettle", seed: 7 }, params: {} }],
        [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
      ),
    );
    assert.deepEqual(statusOf(at).batches, [
      {
        name: "previews-kettle",
        title: "Preview for kettle",
        stages: { done: 0, failed: 0, total: 1 },
        standing: "ready to start",
        next: "thurcast batch run previews-kettle",
      },
    ]);
  });

  test("after its run the previews wait for the person, with the command that decides", () => {
    assert.equal(thurcast(at, "batch", "run", "--json").code, 0);
    const status = statusOf(at);
    assert.deepEqual(status.waiting, [
      {
        for: "you",
        batch: "previews-kettle",
        asset: "kettle",
        round: "r1",
        what: "pick a design",
        stage: "preview",
        next: "thurcast gate pick kettle r1 DESIGN",
      },
    ]);
    assert.deepEqual(status.batches, [
      {
        name: "previews-kettle",
        title: "Preview for kettle",
        stages: { done: 1, failed: 0, total: 1 },
        standing: "waiting for you",
      },
    ]);
  });

  test("a failed stage is listed with its error, its batch's counts and the command that tries it again", () => {
    queue(
      at,
      batch(at.world, "shapes", ["anvil"], [stage("concept", { params: { fail: "the model ran out of memory" } })]),
    );
    assert.equal(thurcast(at, "batch", "run", "shapes", "--json").code, 1);
    const status = statusOf(at);
    assert.equal(status.failed.length, 1);
    const [failed] = status.failed;
    assert.deepEqual(
      { batch: failed?.batch, asset: failed?.asset, stage: failed?.stage, next: failed?.next },
      { batch: "shapes", asset: "anvil", stage: "concept", next: "thurcast batch run shapes" },
    );
    assert.match(failed?.error ?? "", /the model ran out of memory/);
    assert.deepEqual(standingOf(status, "shapes"), {
      name: "shapes",
      title: "Concept for anvil",
      stages: { done: 0, failed: 1, total: 1 },
      approval: "none asked",
      standing: "failed",
    });
  });

  test("--text prints the same facts as lines when stdout is not a terminal", () => {
    const lines = linesOf(at);
    assert.match(lines, /^project demo/);
    assert.match(lines, /waiting for you\s+kettle\s+pick a design: thurcast gate pick kettle r1 DESIGN/);
    assert.match(
      lines,
      /failed\s+Concept for anvil {2}0 of 1 stages done, 1 failed {2}no approval asked\n\s+anvil concept: .*the model ran out of memory\n\s+next: thurcast batch run shapes/,
    );
    assert.match(lines, /spend\s+rentals off, \$0\.00 spent, no ceiling, agent cap \$0\.00 per machine/);
  });

  test("a failed stage that a later batch produced is no longer listed", () => {
    queue(at, batch(at.world, "shapes-again", ["anvil"], [stage("concept", { params: { files: ["a.txt"] } })]));
    assert.equal(thurcast(at, "batch", "run", "shapes-again", "--json").code, 0);
    const status = statusOf(at);
    assert.deepEqual(status.failed, []);
    assert.equal(standingOf(status, "shapes"), undefined);
  });
});

describe("thurcast status names every standing a batch can have", () => {
  test("a refused batch is listed with the reason", () => {
    const at = projectWithRules();
    queue(at, batch(at.world, "needs-bulk", ["urn"], [stage("concept", { storage: "bulk" })]));
    thurcast(at, "batch", "run", "--json");
    const refused = standingOf(statusOf(at), "needs-bulk");
    assert.equal(refused?.standing, "refused");
    assert.match(refused?.reason ?? "", /bulk/);
    assert.match(linesOf(at), /refused\s+Concept for urn .*bulk/);
  });

  test("a stopped batch and a batch held after a stage name the command that resumes them", () => {
    const at = projectWithRules();
    queue(at, batch(at.world, "halted", ["urn"], [stage("concept")]));
    assert.equal(thurcast(at, "batch", "stop", "halted", "--reason", "wrong prompt", "--json").code, 0);
    queue(at, batch(at.world, "held", ["vase"], [stage("concept"), stage("shape", { needs: ["concept"] })]));
    assert.equal(thurcast(at, "batch", "stop-after", "held", "concept", "--json").code, 0);
    assert.equal(thurcast(at, "batch", "run", "held", "--json").code, 0);
    const status = statusOf(at);
    assert.deepEqual(standingOf(status, "halted"), {
      name: "halted",
      title: "Concept for urn",
      stages: { done: 0, failed: 0, total: 1 },
      approval: "none asked",
      standing: "stopped",
      reason: "wrong prompt",
      next: "thurcast batch resume halted",
    });
    const held = standingOf(status, "held");
    assert.equal(held?.standing, "on hold");
    assert.match(held?.reason ?? "", /stopped after concept/);
    assert.equal(held?.next, "thurcast batch resume held");
  });

  test("a stage whose check failed gives the reason and counts as failed, not as done", async () => {
    const at = projectWithRules();
    queue(at, await retopoBatch("retopo", [process.execPath, FAKE_QUADWILD]));
    thurcast(at, "batch", "run", "retopo", "--json");
    const status = statusOf(at);
    const failed = status.failed.find((each) => each.batch === "retopo");
    assert.ok(failed, JSON.stringify(status, null, 1));
    assert.notEqual(failed.error, "");
    assert.equal(failed.next, `thurcast batch rerun ${failed.asset} ${failed.stage} --set KEY=VALUE`);
    const retopo = standingOf(status, "retopo");
    assert.equal(retopo?.standing, "failed");
    assert.equal(retopo?.stages.failed, status.failed.length);
    assert.equal(retopo?.stages.done, (retopo?.stages.total ?? 0) - status.failed.length);
  });

  test("a gate a saved pipeline gave to an agent waits for the person, in the lines and in the JSON alike", () => {
    const at = projectWithRules();
    queue(
      at,
      batch(
        at.world,
        "drafts",
        ["anvil"],
        [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })],
      ),
    );
    assert.equal(thurcast(at, "batch", "run", "--json").code, 0);
    assert.equal(standingOf(statusOf(at), "drafts")?.standing, "waiting for you");
    const { pipeline } = pipelineOf(at.world.store);
    savePipeline(at.world.store, {
      ...pipeline,
      stages: pipeline.stages.map((each) =>
        each.kind === "gate" && each.steps.includes("concept") ? { ...each, decides: "agent" as const } : each,
      ),
    });
    const status = statusOf(at);
    assert.equal(standingOf(status, "drafts")?.standing, "waiting for you");
    assert.deepEqual(
      status.waiting.map((each) => [each.for, each.asset, each.next]),
      [["you", "anvil", "thurcast review approve anvil r1 concept"]],
    );
    assert.match(linesOf(at), /waiting for you\s+anvil\s+approve or redo: thurcast review approve anvil r1 concept/);
  });

  test("while a run works, its stage is running and a batch behind it has no command to start it", async () => {
    const at = projectWithRules();
    const release = join(tempDir("status-hold"), "go");
    const waits = { hold_until_file: release };
    queue(
      at,
      batch(
        at.world,
        "slow",
        [
          { id: "crate", kind: "prop", params: { concept: { fail: "the disk is full" } } },
          { id: "anvil", kind: "prop", params: { concept: waits } },
        ],
        [stage("concept")],
      ),
    );
    queue(at, batch(at.world, "other", ["bucket"], [stage("shape", { params: waits })]));
    const runner = cliStart(at.world, "run", "--batch", "slow");
    try {
      await until(
        () => statusOf(at).running.length === 1 && statusOf(at).failed.length === 1,
        "one failed, one running",
      );
      const status = statusOf(at);
      assert.equal(status.runner.working, true);
      assert.deepEqual(
        status.running.map(({ batch, asset, stage, on }) => ({ batch, asset, stage, on })),
        [{ batch: "slow", asset: "anvil", stage: "concept", on: "this machine" }],
      );
      assert.equal(standingOf(status, "slow")?.standing, "running");
      const other = standingOf(status, "other");
      assert.equal(other?.standing, "ready to start");
      assert.equal(other?.next, undefined);
      assert.match(other?.reason ?? "", /another run is working/);
      const lines = linesOf(at);
      assert.match(lines, /running\s+Concept for crate and anvil {2}anvil concept, on this machine/);
      assert.match(
        lines,
        /running\s+Concept for crate and anvil {2}0 of 2 stages done, 1 failed {2}no approval asked\n\s+crate concept: .*the disk is full/,
      );
    } finally {
      writeFileSync(release, "");
      await runner.exited;
    }
  });

  test("a job two batches hold is running in the batch that runs it, not in the older one on hold", async () => {
    const at = projectWithRules();
    const release = join(tempDir("status-shared-job"), "go");
    const same = [stage("concept", { params: { hold_until_file: release } })];
    queue(at, batch(at.world, "older", ["anvil"], same, { round: "older" }));
    const stopped = thurcast(at, "batch", "stop", "older", "--reason", "kept for later");
    assert.equal(stopped.code, 0, stopped.stderr);
    queue(at, batch(at.world, "newer", ["anvil", "crate"], same, { round: "newer" }));
    const runner = cliStart(at.world, "run", "--batch", "newer");
    try {
      await until(() => statusOf(at).running.length > 0, "a job is running");
      const status = statusOf(at);
      assert.deepEqual([...new Set(status.running.map(({ batch }) => batch))], ["newer"]);
      assert.deepEqual(
        status.batches.map(({ name, standing }) => [name, standing]),
        [["newer", "running"]],
      );
      const lines = linesOf(at);
      assert.match(lines, /running\s+Concept for anvil and crate {2}anvil concept, on this machine/);
      assert.equal(lines.match(/^running/gm)?.length, 2);
    } finally {
      writeFileSync(release, "");
      await runner.exited;
    }
  });

  test("settings that cannot be read are a problem on the answer, not a crash", () => {
    const at = projectWithRules();
    mkdirSync(join(at.world.store, "_pipeline"), { recursive: true });
    writeFileSync(
      join(at.world.store, "_pipeline", "settings.json"),
      JSON.stringify({ rentals: { agentCap: "a lot" } }),
    );
    const status = statusOf(at);
    assert.equal(status.spend.agent_cap, null);
    assert.match(status.problems.join("\n"), /rental settings cannot be read/);
    assert.match(linesOf(at), /agent cap unknown/);
  });

  test("a rental record that cannot be read is counted, since its machine may still be up", () => {
    const at = projectWithRules();
    const records = join(at.world.store, "_pipeline", "rentals", "instances");
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, "broken.json"), "{not json");
    assert.equal(statusOf(at).spend.unreadable_records, 1);
    assert.match(linesOf(at), /machine unknown\s+1 rental records cannot be read/);
  });
});

function rentalProject(): Side {
  const world = rentalWorld();
  const config = join(tempDir("status-config"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
  return { world, config };
}

for (const { where, zone, since, shown } of [
  { where: "east", zone: "Asia/Tokyo", since: "2026-03-04T15:30:00Z", shown: "2026-03-05 00:30" },
  { where: "west", zone: "Pacific/Honolulu", since: "2026-03-05T09:30:00Z", shown: "2026-03-04 23:30" },
])
  test(`a time of an earlier day has the date of its own zone, ${where} of UTC`, (t) => {
    const found = statusOf(projectWithRules());
    const { TZ } = process.env;
    t.after(() => {
      if (TZ === undefined) delete process.env.TZ;
      else process.env.TZ = TZ;
    });
    process.env.TZ = zone;
    const running = [{ batch: "b1", asset: "lantern", stage: "shape", on: "this machine", since }];
    const lines = statusLines({ ...found, running }, new Date("2026-03-07T12:00:00Z")).join("\n");
    assert.match(lines, new RegExp(`lantern shape, on this machine since ${shown}\\n`));
  });

describe("thurcast status keeps what the provider answered", () => {
  test("a batch the provider refused says why and how to try again, and trying again rents and is counted", async (t) => {
    const at = rentalProject();
    const provider = await startProvider(t, { refuse_create: { status: 402, detail: "insufficient balance" } });
    writeSettings(at.world, enabled(provider));
    addBatch(at.world, rentedBatch("b1", ["anvil"]));
    assert.equal(coreCli(at.world, "run").code, 1);

    const refused = standingOf(statusOf(at), "b1");
    assert.equal(refused?.standing, "refused");
    assert.match(refused?.reason ?? "", /insufficient balance/);
    assert.equal(refused?.next, "thurcast batch run b1");
    assert.match(linesOf(at), /refused\s+Shape for anvil .*insufficient balance\n\s+next: thurcast batch run b1/);

    await provider.behave({ refuse_create: null });
    assert.equal(thurcast(at, "batch", "run", "b1", "--json").code, 0);
    const after = statusOf(at);
    assert.equal(standingOf(after, "b1"), undefined);
    assert.equal(after.spend.rentals, "on");
    assert.ok(after.spend.spent > 0);
    assert.deepEqual(after.spend.machines_up, []);
  });

  test("a run that waits for a machine says for which, and that nothing is charged", async (t) => {
    const at = rentalProject();
    const noStock = { status: 400, detail: "There are no longer any instances available" };
    const provider = await startProvider(t, { refuse_create: noStock });
    writeSettings(at.world, enabled(provider, { gpuRetrySeconds: 0.05 }));
    addBatch(at.world, rentedBatch("b1", ["anvil"]));
    const runner = cliStart(at.world, "run", "--wait-for-gpu");
    try {
      await until(() => standingOf(statusOf(at), "b1")?.standing === "waiting for a machine", "the wait to show");
      const waiting = standingOf(statusOf(at), "b1");
      assert.match(waiting?.reason ?? "", new RegExp(`for a ${RTX_4090} since .*nothing is charged`));
      assert.equal(waiting?.next, undefined);
    } finally {
      await provider.behave({ refuse_create: null });
      await runner.exited;
    }
  });

  test("a run whose machine gives no answer says since when", async (t) => {
    const at = rentalProject();
    const provider = await startProvider(t, { silent_questions: 100 });
    writeSettings(at.world, enabled(provider));
    addBatch(at.world, rentedBatch("b1", ["anvil"]));
    const runner = cliStartWith(at.world, { THURCAST_REQUEST_TIMEOUT_MS: "9000" }, "run");
    try {
      await until(() => statusOf(at).running[0]?.silent_since !== undefined, "the silence to show");
      assert.match(
        linesOf(at),
        /running\s+Shape for anvil {2}anvil shape, .*, no answer from the machine since (\d{4}-\d\d-\d\d )?\d\d:\d\d, /,
      );
    } finally {
      await provider.behave({ silent_questions: 0 });
      await runner.exited;
    }
  });

  test("a run on a machine that reports its step says how far it is and when it last moved", async (t) => {
    const at = rentalProject();
    const reported = { phase: "compute", step: "shape", done: 3, of: 12, quiet_seconds: 600 };
    const provider = await startProvider(t, { never_finish: true, running: reported });
    writeSettings(at.world, enabled(provider));
    addBatch(at.world, rentedBatch("b1", ["anvil"]));
    const runner = cliStartWith(at.world, {}, "run");
    try {
      await until(() => statusOf(at).running[0]?.last_sign_at !== undefined, "the step to show");
      assert.match(
        linesOf(at),
        /3 of 12, drawing on the machine: shape since (\d{4}-\d\d-\d\d )?\d\d:\d\d, last sign of life (\d{4}-\d\d-\d\d )?\d\d:\d\d, /,
      );
    } finally {
      await provider.behave({ never_finish: false });
      await runner.exited;
    }
  });
});

test("a step whose rented machine is deleted is not running, also while another batch runs", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const config = join(tempDir("status-cut-short"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  const at = { world, config };
  const isRunning = (name: string) => statusOf(at).running.some((each) => each.batch === name);
  addBatch(world, rentedBatch("cut", ["anvil"], { sleep_ms: 60_000 }));
  const first = cliStart(world, "run");
  await until(() => isRunning("cut"), "the rented step to run");
  first.child.kill("SIGKILL");
  await first.exited;
  assert.equal(coreCli(world, "rentals", "watchdog").code, 0);
  const records = join(world.store, "_pipeline", "rentals", "instances");
  for (const file of readdirSync(records)) {
    const record = JSON.parse(readFileSync(join(records, file), "utf8"));
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const times = { created_at: anHourAgo, running_at: anHourAgo, deleted_at: anHourAgo };
    writeFileSync(join(records, file), JSON.stringify({ ...record, ...times }));
  }

  const release = join(tempDir("status-cut-short"), "go");
  addBatch(world, batch(world, "other", ["barrel"], [stage("concept", { params: { hold_until_file: release } })]));
  const second = cliStart(world, "run", "--batch", "other");
  try {
    await until(() => isRunning("other"), "the other batch to run");
    assert.equal(isRunning("cut"), false);
    const { standing, reason, next } = standingOf(statusOf(at), "cut") ?? {};
    assert.equal(standing, "ready to start");
    assert.match(reason ?? "", /^stopped, not finished: its rented machine is deleted; another run is working/);
    assert.equal(next, "thurcast batch run cut");
  } finally {
    writeFileSync(release, "");
    await second.exited;
  }
});
