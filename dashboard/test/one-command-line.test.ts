import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { describe, test } from "node:test";
import {
  creations,
  enabled,
  PRICE_PER_HOUR,
  projectedCost,
  RTX_4090,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeAccountSettings,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { crateManifest } from "../../core/test/fixture-store.ts";
import { tryLock } from "../../core/src/runner/lock.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { batch, fakeWorker, stage, started, tempDir } from "../../core/test/runner/support.ts";
import type { DryRunReport } from "../src/dry-run.ts";
import type { Status } from "../src/status.ts";
import {
  answer,
  emptyProject,
  fileOf,
  lines,
  projectWithRules,
  refusal,
  type Side,
  snapshot,
  thurcast,
  shownNow,
} from "./command-support.ts";

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const PRICES = { [RTX_4090]: PRICE_PER_HOUR };

const queueLocal = (at: Side, name: string, assets: string[]) =>
  answer(at, "batch", "add", fileOf(`${name}.json`, batch(at.world, name, assets, [stage("concept")])));

const limited = (name: string, maxCost: number) =>
  rentedBatch(name, ["lantern", "crate"], {}, { workers: { gpu: rentedWorker({ max_cost: maxCost }) } });

const instance = (name: string, more: object) => ({
  version: 2,
  name,
  provider: "runpod",
  account: "runpod",
  id: `pod-${name}`,
  batch: "b1",
  round: "r1",
  worker: "gpu",
  stages: ["shape"],
  gpu_type: RTX_4090,
  gpu_count: 1,
  price_per_hour: 0.6,
  projected_seconds: 60,
  created_at: new Date(Date.now() - 3_600_000).toISOString(),
  running_at: new Date(Date.now() - 3_500_000).toISOString(),
  deleted_at: null,
  jobs: 1,
  sampled: { model_load: 0, compute: 0, waiting: 0 },
  ...more,
});

function recordInstances(at: Side, records: ReturnType<typeof instance>[]) {
  const folder = join(at.world.store, "_pipeline", "rentals", "instances");
  mkdirSync(folder, { recursive: true });
  for (const record of records) writeFileSync(join(folder, `${record.name}.json`), JSON.stringify(record));
}

describe("batch run --dry-run says what a run would do and does none of it", () => {
  test("local jobs are named with where they run, and nothing is written", () => {
    const at = emptyProject();
    queueLocal(at, "props", ["lantern", "crate"]);
    const before = snapshot(at.world.store);

    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");

    assert.deepEqual(
      plan.stages.map(({ stage, assets, where }) => ({ stage, assets, where })),
      [{ stage: "concept", assets: ["lantern", "crate"], where: "on this machine's GPU" }],
    );
    assert.equal(plan.jobs, 2);
    assert.deepEqual(plan.rentals, []);
    assert.equal(plan.would_refuse, null);
    assert.match(
      lines(at, "batch", "run", "--dry-run"),
      /would start\s+concept: lantern, crate, on this machine's GPU/,
    );
    assert.deepEqual(snapshot(at.world.store), before);
    assert.deepEqual(started(at.world), []);
  });

  test("a named batch is planned alone", () => {
    const at = emptyProject();
    queueLocal(at, "props", ["lantern"]);
    queueLocal(at, "machines", ["robot"]);
    const plan = answer<DryRunReport>(at, "batch", "run", "machines", "--dry-run");
    assert.equal(plan.batch, "machines");
    assert.deepEqual(
      plan.stages.map(({ assets }) => assets),
      [["robot"]],
    );
    const missing = refusal(at, "batch", "run", "robots", "--dry-run");
    assert.equal(missing.code, 1);
    assert.match(missing.error, /no batch named robots is in the queue.*thurcast batch list/);
  });

  test("a rented batch shows its GPU, its cost, every limit and what is spent, and rents nothing", async (t) => {
    const at = emptyProject();
    const provider = await startProvider(t);
    writeSettings(at.world, enabled(provider, { prices: PRICES, ceiling: 5 }));
    answer(at, "batch", "add", fileOf("shapes.json", limited("shapes", 2)), "--hold");
    answer(at, "batch", "add", fileOf("dear.json", limited("dear", 0.01)), "--hold");
    recordInstances(at, [instance("old", { deleted_at: new Date().toISOString() })]);
    const before = snapshot(at.world.store);

    const plan = answer<DryRunReport>(at, "batch", "run", "shapes", "--dry-run");

    assert.deepEqual(
      plan.rentals.map(({ batch, gpu_type, jobs, max_cost }) => ({ batch, gpu_type, jobs, max_cost })),
      [{ batch: "shapes", gpu_type: RTX_4090, jobs: 2, max_cost: 2 }],
    );
    assert.equal(plan.projected_cost, projectedCost(2));
    assert.equal(plan.ceiling, 5);
    assert.ok(Math.abs(plan.spent - 0.6) < 0.01, String(plan.spent));
    assert.match(plan.would_refuse ?? "", /shapes is stopped \(queued on hold.*thurcast batch resume shapes/);
    const said = lines(at, "batch", "run", "shapes", "--dry-run");
    assert.match(
      said,
      /would rent\s+NVIDIA GeForce RTX 4090 for Shape for lantern and crate: 2 jobs of shape, about \$0\.16, batch limit \$2\.00/,
    );
    assert.match(said, /spend\s+\$0\.60 spent, ceiling \$5\.00/);
    assert.match(
      answer<DryRunReport>(at, "batch", "run", "dear", "--dry-run").problems.join("\n"),
      /the limit of batch dear is \$0\.0100/,
    );
    assert.deepEqual(snapshot(at.world.store), before);
    assert.deepEqual(creations(await provider.state()), []);
  });
});

describe("a dry run agrees with the run that follows it", () => {
  const ran = (at: Side, ...args: string[]) =>
    JSON.parse(thurcast(at, "batch", "run", ...args, "--json").stdout) as {
      ran: number;
      refused: { batch: string }[];
      left?: { batch: string; problem: string | null }[];
    };

  test("a redo of a done batch is planned, and the run starts it", () => {
    const at = emptyProject();
    queueLocal(at, "props", ["lantern"]);
    assert.equal(ran(at).ran, 1);
    assert.match(answer<DryRunReport>(at, "batch", "run", "--dry-run").would_refuse ?? "", /no job in the queue can/);
    answer(
      at,
      "review",
      "redo",
      "lantern",
      "r1",
      "concept",
      ...shownNow(at, "lantern", "concept"),
      "--comment",
      "rounder",
    );
    for (const only of [["props"], []]) {
      const plan = answer<DryRunReport>(at, "batch", "run", ...only, "--dry-run");
      assert.deepEqual([plan.jobs, plan.would_refuse], [1, null]);
    }
    assert.equal(ran(at, "props").ran, 1);
  });

  test("a rented batch that is refused is a problem of that batch and stops no other", () => {
    const at = emptyProject();
    queueLocal(at, "props", ["lantern"]);
    queueRented(at, rentedBatch("shapes", ["crate"]));
    writeSettings(at.world, { enabled: false, agentCap: 9 } as Parameters<typeof writeSettings>[1]);
    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.deepEqual([plan.jobs, plan.would_refuse], [1, null]);
    assert.match(plan.problems.join("\n"), /batch shapes is refused: .*rentals\.enabled is not true/);
    const locals = ran(at, "--all");
    assert.deepEqual([locals.ran, locals.refused, locals.left?.map(({ batch }) => batch)], [1, [], ["shapes"]]);
    assert.match(locals.left?.[0]?.problem ?? "", /rentals\.enabled is not true/);
    const named = ran(at, "shapes");
    assert.deepEqual([named.ran, named.refused.map(({ batch }) => batch)], [0, ["shapes"]]);
  });

  test("a batch over its limit starts none of its rented jobs and says why", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES, agentCap: 9 } as object));
    queueRented(at, limited("dear", 0.01));
    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.equal(plan.jobs, 0);
    assert.match(plan.would_refuse ?? "", /the limit of batch dear is \$0\.0100/);
  });

  function queueRented(at: Side, content: Batch) {
    at.world.env.RUNPOD_API_KEY = "test-key";
    answer(at, "batch", "add", fileOf(`${content.name}.json`, content), "--hold");
    const entry = join(at.world.store, "_pipeline", "queue", `${content.name}.json`);
    const { stop: _, ...held } = JSON.parse(readFileSync(entry, "utf8"));
    writeFileSync(entry, JSON.stringify({ ...held, state: "queued" }));
  }

  function stopTheShape(at: Side, asset: string) {
    const record = join(at.world.store, asset, "manifest.json");
    const manifest = JSON.parse(readFileSync(record, "utf8"));
    manifest.rounds.r1.stages.shape.state = "stopped";
    writeFileSync(record, JSON.stringify(manifest));
  }

  const instancesOf = (at: Side) => join(at.world.store, "_pipeline", "rentals", "instances");
  const settingsOf = (at: Side) => readFileSync(join(at.world.store, "_pipeline", "settings.json"), "utf8");
  const rentedInstances = (at: Side) =>
    readdirSync(instancesOf(at)).map((file) => JSON.parse(readFileSync(join(instancesOf(at), file), "utf8")));

  const twoMachines = (shape: object = {}) =>
    rentedBatch(
      "pair",
      ["crate"],
      {},
      {
        workers: { first: rentedWorker(shape), second: rentedWorker() },
        stages: ["shape", "skin"].map((name, at) =>
          stage(name, { worker: at === 0 ? "first" : "second", placement: "rented" }),
        ),
      },
    );

  test("the limit of one machine stops that machine only", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES }));
    queueRented(at, twoMachines({ max_cost: 0.01 }));
    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.deepEqual([plan.stages.map((each) => each.stage), plan.would_refuse], [["skin"], null]);
    assert.match(plan.problems.join("\n"), /batch pair rents no machine for shape: the limit of batch pair is/);
    assert.equal(ran(at).ran, 1);
  });

  test("machines over the ceiling only together are a warning, since a run counts what each one really cost", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES, ceiling: 0.1 }));
    queueRented(at, twoMachines());
    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.deepEqual([plan.jobs, plan.would_refuse, plan.problems.length], [2, null, 1]);
    assert.match(plan.problems[0] ?? "", /together.*the later ones may be refused/);
    assert.equal(ran(at).ran, 2);
  });

  test("the ceiling of the only account is a refusal", async (t) => {
    const at = emptyProject();
    const { url } = await startProvider(t);
    const account = { id: "main", provider: "runpod", label: "Main", baseUrl: url, ceiling: 0.01, enabled: true };
    writeAccountSettings(at.world, { enabled: true, ceiling: 5, prices: PRICES, accounts: [account] });
    queueRented(at, rentedBatch("shapes", ["crate"]));
    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.equal(plan.jobs, 0);
    assert.match(plan.would_refuse ?? "", /the ceiling of account main is \$0\.0100/);
    assert.equal(ran(at).ran, 0);
  });

  test("a job stopped in another batch is not planned", () => {
    const at = emptyProject();
    queueLocal(at, "props", ["lantern"]);
    assert.equal(ran(at).ran, 1);
    const record = join(at.world.store, "lantern", "manifest.json");
    const manifest = JSON.parse(readFileSync(record, "utf8"));
    manifest.rounds.r1.stages.concept.state = "stopped";
    writeFileSync(record, JSON.stringify(manifest));
    assert.deepEqual([answer<DryRunReport>(at, "batch", "run", "--dry-run").jobs, ran(at).ran], [0, 0]);
  });

  test("a stopped job adds nothing to the cost its batch is held to", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES }));
    queueRented(at, limited("whole", 2));
    assert.equal(ran(at, "whole").ran, 2);
    stopTheShape(at, "lantern");
    rmSync(join(at.world.store, "crate"), { recursive: true });
    queueRented(at, limited("both", 0.12));
    const plan = answer<DryRunReport>(at, "batch", "run", "both", "--dry-run");
    assert.deepEqual([plan.rentals[0]?.jobs, plan.jobs, plan.would_refuse], [1, 1, null]);
    assert.equal(ran(at, "both").ran, 1);
  });

  test("a machine too dear for the ceiling does not hide that the others together are over it", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES, ceiling: 0.12 }));
    queueRented(at, rentedBatch("large", ["lantern", "crate", "robot"]));
    queueRented(at, twoMachines());
    const { problems } = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.match(problems.join("\n"), /batch large rents no machine/);
    assert.match(problems.join("\n"), /together.*the later ones may be refused/);
  });

  test("a machine that may be one of several types is planned at the price it may reach", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t)));
    const machine = (highest: number) =>
      rentedWorker({
        price_per_hour: 0.4,
        fallback_gpus: [{ gpu_type: "NVIDIA L40", price_per_hour: 0.8 }],
        max_price_per_hour: highest,
      });
    queueRented(at, rentedBatch("either", ["crate"], {}, { workers: { gpu: machine(1) } }));
    const either = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.deepEqual([either.rentals[0]?.price_per_hour, either.jobs], [0.8, 1]);
    assert.match(
      lines(at, "batch", "run", "--dry-run"),
      /would rent\s+NVIDIA GeForce RTX 4090 or NVIDIA L40 for Shape for crate/,
    );
    queueRented(at, rentedBatch("none", ["robot"], {}, { workers: { gpu: machine(0.1) } }));
    const none = answer<DryRunReport>(at, "batch", "run", "none", "--dry-run");
    assert.equal(none.jobs, 0);
    assert.match(none.would_refuse ?? "", /over the \$0\.1000 per hour it allows/);
  });

  const eitherMachine = (more: object = {}) =>
    rentedWorker({
      price_per_hour: 0.89,
      fallback_gpus: [{ gpu_type: "NVIDIA A40", price_per_hour: 0.3 }],
      ...more,
    });
  const hourly = (at: Side) => rentedInstances(at).map(({ price_per_hour }) => price_per_hour);

  test("a refused machine does not lower the price shown for the next one", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { ceiling: 0.15 }));
    const pair = twoMachines();
    const workers = { first: rentedWorker({ price_per_hour: 0.89, max_cost: 0.01 }), second: eitherMachine() };
    queueRented(at, { ...pair, workers });
    const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
    assert.deepEqual([plan.rentals[1]?.price_per_hour, plan.jobs], [0.89, 1]);
    assert.equal(ran(at).ran, 1);
    assert.deepEqual(hourly(at), [0.89]);
  });

  test("a stopped job leaves the price the remaining jobs can reach", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t)));
    const either = (name: string, maxCost: number) =>
      rentedBatch(name, ["lantern", "crate"], {}, { workers: { gpu: eitherMachine({ max_cost: maxCost }) } });
    queueRented(at, either("whole", 2));
    assert.equal(ran(at, "whole").ran, 2);
    stopTheShape(at, "lantern");
    rmSync(join(at.world.store, "crate"), { recursive: true });
    queueRented(at, either("both", 0.12));
    const [rental] = answer<DryRunReport>(at, "batch", "run", "both", "--dry-run").rentals;
    assert.deepEqual([rental?.jobs, rental?.price_per_hour], [1, 0.89]);
  });

  test("a creation that never answered is not counted as spent", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES }));
    queueRented(at, rentedBatch("first", ["crate"]));
    assert.equal(ran(at).ran, 1);
    const [record] = rentedInstances(at);
    assert.ok(record);
    const longAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const { stop_at: _, ...rest } = record;
    writeFileSync(
      join(instancesOf(at), `${record.name}.json`),
      JSON.stringify({ ...rest, id: null, deleted_at: null, created_at: longAgo }),
    );
    writeSettings(at.world, { ...JSON.parse(settingsOf(at)).rentals, ceiling: 0.5 });
    queueRented(at, rentedBatch("second", ["robot"]));
    const plan = answer<DryRunReport>(at, "batch", "run", "second", "--dry-run");
    assert.deepEqual([plan.spent, plan.jobs, plan.would_refuse], [0, 1, null]);
    assert.equal(ran(at, "second").ran, 1);
  });

  test("a GPU another program holds is a wait, not a refusal", async () => {
    const at = emptyProject();
    const workers = { fake: fakeWorker(at.world, 4000) };
    answer(
      at,
      "batch",
      "add",
      fileOf("props.json", batch(at.world, "props", ["lantern"], [stage("concept")], { workers })),
    );
    const gpu = await tryLock(at.world.env.THURCAST_GPU_LOCK ?? "", "test");
    assert.ok("release" in gpu);
    try {
      const plan = answer<DryRunReport>(at, "batch", "run", "--dry-run");
      assert.deepEqual([plan.jobs, plan.would_refuse], [1, null]);
      assert.match(plan.problems.join("\n"), /holds this machine's GPU/);
    } finally {
      await gpu.release();
    }
  });
});

describe("a flag, a project or a store a command cannot use is never passed over", () => {
  test("a command refuses the flags of another one, and does nothing", () => {
    const at = emptyProject();
    const file = fileOf("props.json", batch(at.world, "props", ["lantern"], [stage("concept")]));
    for (const words of [
      ["batch", "add", file, "--dry-run"],
      ["rental", "watchdog", "--dry-run"],
      ["batch", "run", "--hold"],
    ]) {
      const { code, error } = refusal(at, ...words);
      assert.equal(code, 2, words.join(" "));
      assert.match(error, /does not take --(dry-run|hold)/);
    }
    assert.deepEqual(answer<{ batches: unknown[] }>(at, "batch", "list").batches, []);
  });

  test("the command that comes next names a project that is not the first", () => {
    const at = emptyProject();
    const second = tempDir("second-store");
    answer(at, "project", "create", "second", "--name", "Second", "--profile", "generic", "--store", second);
    const file = fileOf("props.json", batch(at.world, "props", ["lantern"], [stage("concept")]));
    const { release } = answer<{ release: string }>(at, "batch", "add", file, "--hold", "--project", "second");
    assert.equal(release, "thurcast batch resume props --project second");
    const plan = answer<DryRunReport>(at, "batch", "run", "props", "--dry-run", "--project", "second");
    assert.match(plan.would_refuse ?? "", /thurcast batch resume props --project second/);
  });

  test("a store folder that is gone is refused by name", () => {
    const at = emptyProject();
    rmSync(at.world.store, { recursive: true });
    for (const words of [
      ["store", "verify"],
      ["batch", "run", "--dry-run"],
      ["rental", "spend"],
      ["rental", "watchdog"],
      ["final", "report", "final-1"],
    ]) {
      const { code, error } = refusal(at, ...words);
      assert.equal(code, 1, error);
      assert.match(error, /the store .* cannot be found.*thurcast settings set store PATH/);
    }
  });
});

describe("batch add --hold queues a batch that only a release starts", () => {
  test("status shows it on hold with the command that releases it, and a run leaves it alone", () => {
    const at = emptyProject();
    const file = fileOf("props.json", batch(at.world, "props", ["lantern"], [stage("concept")]));
    assert.deepEqual(answer(at, "batch", "add", file, "--hold"), {
      added: "props",
      title: "Concept for lantern",
      state: "stopped",
      release: "thurcast batch resume props",
    });
    assert.deepEqual(answer<Status>(at, "status").batches, [
      {
        name: "props",
        title: "Concept for lantern",
        stages: { done: 0, failed: 0, total: 1 },
        approval: "none asked",
        standing: "on hold",
        reason: "queued on hold until it is released",
        next: "thurcast batch resume props",
      },
    ]);
    answer(at, "batch", "run");
    assert.deepEqual(started(at.world), []);
    answer(at, "batch", "resume", "props");
    answer(at, "batch", "run");
    assert.deepEqual(started(at.world), ["lantern/concept"]);
  });

  test("an agent queues or releases a batch over the agent cap with a warning, and its dry run says it rents nothing", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: PRICES, agentCap: 0 }));
    const file = fileOf("shapes.json", rentedBatch("shapes", ["crate"]));
    assert.match(
      lines(at, "batch", "add", file, "--hold"),
      /batch Shape for crate: on hold.*thurcast batch resume shapes/,
    );
    assert.match(lines(at, "batch", "resume", "shapes"), /warning: this would be refused at the start.*agent cap/);
    const plan = answer<DryRunReport>(at, "batch", "run", "shapes", "--dry-run");
    assert.match(
      plan.problems.join("\n"),
      /a run an agent starts rents no machine for shape.*agent cap of \$0\.00 per machine/,
    );
    const other = fileOf("other.json", rentedBatch("other", ["barrel"]));
    assert.match(
      lines(at, "batch", "add", other),
      /batch Shape for barrel: queued\n(.*\n)*warning: this would be refused/,
    );
  });
});

describe("final images are queued and reported on the project of the config", () => {
  const listed = [{ id: "blue-lantern", kind: "hero", prompt: "A blue clay lantern", width: 512, height: 512 }];

  test("final queue --hold prepares the paid batch and final report reads it", () => {
    const at = projectWithRules();
    const list = fileOf("images.json", { images: listed });
    const queued = answer(
      at,
      ...["final", "queue", "--list", list, "--revision", REVISION, "--max-cost", "1.5", "--hold"],
    );
    assert.deepEqual(queued, {
      added: "final-1",
      direction: null,
      linked: [],
      assets: ["blue-lantern"],
      dry_run: "thurcast batch run final-1 --dry-run",
      release: "thurcast batch resume final-1",
    });
    assert.equal(answer<Status>(at, "status").batches[0]?.standing, "on hold");
    const plan = answer<DryRunReport>(at, "batch", "run", "final-1", "--dry-run");
    assert.deepEqual(
      plan.rentals.map(({ gpu_type, max_cost }) => [gpu_type, max_cost]),
      [["NVIDIA A40", 1.5]],
    );
    const report = answer<{ missing: string[]; cost: number }>(at, "final", "report", "final-1");
    assert.deepEqual(report.missing, ["blue-lantern"]);
    assert.equal(report.cost, 0);
    assert.match(lines(at, "final", "report", "final-1"), /blue-lantern\s+not drawn/);
  });

  test("a drawn image is reported by its absolute path", () => {
    const at = projectWithRules();
    const list = fileOf("images.json", { images: listed });
    answer(at, "final", "queue", "--list", list, "--revision", REVISION, "--hold");
    const folder = join(at.world.store, "blue-lantern");
    mkdirSync(folder, { recursive: true });
    const drawn = crateManifest();
    const final = { ...drawn.rounds.r1.stages.concept, outputs: { "final/final-1/final.png": "1".repeat(64) } };
    const rounds = { "final-1": { ...drawn.rounds.r1, stages: { final } } };
    writeFileSync(join(folder, "manifest.json"), JSON.stringify({ ...drawn, id: "blue-lantern", rounds }));
    const { images } = answer<{ images: { picture: string }[] }>(at, "final", "report", "final-1");
    assert.deepEqual(
      images.map(({ picture }) => picture),
      [join(folder, "final/final-1/final.png")],
    );
    assert.ok(isAbsolute(images[0]?.picture ?? ""));
  });

  test("any GPU type that holds the model can be asked for, up to a price", () => {
    const at = projectWithRules();
    const queue = [
      "final",
      "queue",
      "--list",
      fileOf("images.json", { images: listed }),
      "--revision",
      REVISION,
      "--hold",
    ];
    answer(at, ...queue, "--any-gpu", "--as-written", "--max-price", "0.7");
    const [rental] = answer<DryRunReport>(at, "batch", "run", "final-1", "--dry-run").rentals;
    assert.deepEqual([rental?.gpu_type, rental?.fallback_gpus], ["NVIDIA A40", ["NVIDIA RTX A6000"]]);
    const both = refusal(at, ...queue, "--any-gpu", "--gpu", "NVIDIA A40");
    assert.deepEqual([both.code, /--gpu or --any-gpu/.test(both.error)], [2, true]);
  });

  test("wrong flags are wrong usage, and an unknown batch is refused", () => {
    const at = projectWithRules();
    assert.equal(refusal(at, "final", "queue", "--max-cost", "none").code, 2);
    const unknown = refusal(at, "final", "report", "final-9");
    assert.equal(unknown.code, 1);
    assert.match(unknown.error, /no batch of final images is named final-9/);
  });
});

describe("rental spend and rental watchdog", () => {
  test("spend is shown against the ceiling, per account and per machine, with the machines not deleted on record", () => {
    const at = emptyProject();
    writeSettings(at.world, { enabled: true, ceiling: 5 });
    recordInstances(at, [
      instance("old", {
        deleted_at: new Date().toISOString(),
        sampled: { model_load: 300, compute: 1800, waiting: 100 },
        transfers: { files: 4, bytes: 1000, retries: 0, seconds: 900 },
      }),
      instance("up", {}),
    ]);

    const spend = answer<{ spent: number; ceiling: number; not_deleted: string[]; accounts: { spent: number }[] }>(
      at,
      ...["rental", "spend"],
    );
    assert.equal(spend.ceiling, 5);
    assert.ok(Math.abs(spend.spent - 1.2) < 0.01, String(spend.spent));
    assert.deepEqual(spend.not_deleted, ["up"]);

    const said = lines(at, "rental", "spend");
    assert.match(said, /spend\s+rentals on, \$1\.20 spent of \$5\.00, \$3\.80 remains/);
    assert.match(said, /machine\s+old\s+NVIDIA GeForce RTX 4090 for b1, \$0\.60, deleted/);
    assert.match(
      said,
      /old .*the card computed 50 % of 3600 s paid: start-up 100 s, load 300 s, compute 1800 s, waiting 1400 s; files moved for 900 s/,
    );
    assert.match(said, /not deleted\s+up .*thurcast rental watchdog/);
  });

  test("the watchdog deletes the machine a dead run left and nothing of anyone else", async (t) => {
    const at = emptyProject();
    const provider = await startProvider(t);
    writeSettings(at.world, enabled(provider));
    at.world.env.RUNPOD_API_KEY = "test-key";
    await provider.seedPod("someone-else");
    await provider.seedPod("up");
    recordInstances(at, [instance("up", {})]);

    const swept = answer<{ ok: boolean; deleted: { name: string }[] }>(at, "rental", "watchdog");

    assert.deepEqual([swept.ok, swept.deleted.map(({ name }) => name)], [true, ["up"]]);
    assert.deepEqual(
      (await provider.state()).pods.map(({ name }) => name),
      ["someone-else"],
    );
    assert.deepEqual(answer<{ not_deleted: string[] }>(at, "rental", "spend").not_deleted, []);
  });

  test("a watchdog that cannot ask the provider prints its report and exits 1", () => {
    const at = emptyProject();
    writeSettings(at.world, { enabled: true, ceiling: 5, baseUrl: "http://127.0.0.1:9/v2" });
    at.world.env.RUNPOD_API_KEY = "test-key";
    recordInstances(at, [instance("up", {})]);
    const done = thurcast(at, "rental", "watchdog", "--json");
    assert.equal(done.code, 1);
    assert.equal(JSON.parse(done.stdout).ok, false);
    assert.match(done.stderr, /no deletion on record/);
  });
});

describe("store verify and the removed pipeline commands", () => {
  test("store verify passes a sound store and exits 1 when a file changed", () => {
    const at = emptyProject();
    queueLocal(at, "props", ["lantern"]);
    answer(at, "batch", "run");
    assert.equal(answer<{ ok: boolean }>(at, "store", "verify").ok, true);
    const [file] = Object.keys(snapshot(join(at.world.store, "lantern"))).filter((name) => name !== "manifest.json");
    writeFileSync(join(at.world.store, "lantern", file ?? ""), "changed");
    const broken = thurcast(at, "store", "verify", "--text");
    assert.equal(broken.code, 1);
    assert.match(broken.stdout, /mismatch\s+lantern\//);
  });

  test("every pipeline command is refused with one line that says what replaced it", () => {
    const at = { ...emptyProject(), config: "/nonexistent/dashboard.json" };
    const line =
      /^(\{"error":")?(thurcast: )?the saved pipeline is gone: .*thurcast asset steps.*thurcast board show("\})?\n$/;
    for (const words of [["show"], ["save", "stages.json", "--base", "1"], ["check", "stages.json"], ["--help"], []]) {
      const gone = thurcast(at, "pipeline", ...words);
      assert.equal(gone.code, 2);
      assert.equal(gone.stdout, "");
      assert.match(gone.stderr, line);
    }
  });
});
