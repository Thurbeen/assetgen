import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { DryRun } from "../src/rental/dry-run.ts";
import { readQueue } from "../src/runner/queue.ts";
import { writeSettings } from "./rental/support.ts";
import { flatPng } from "./references/pictures.ts";
import { cli, cliJson, makeWorld, type World } from "./runner/support.ts";

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const PROJECT = {
  name: "Fixture",
  canvas: { width: 768, height: 1024, square_side: 1024, steps: 4 },
  style: { concept: "plain test style", edit: "Redraw this subject." },
  framing: "Entirely in frame, on a plain background.",
  consistency: "Same subject, same design.",
  front_phrases: ["facing the viewer"],
  facing_redraws: 2,
  pose: { humanoid: "A" },
  kinds: { prop: { body: "object", views: ["back"] } },
};

async function listed(pictures = 3) {
  const world = makeWorld();
  const home = world.env.HOME ?? "";
  const project = join(home, "project.json");
  const list = join(home, "pictures.json");
  const rows = await Promise.all(
    Array.from({ length: pictures }, async (_, index) => {
      const picture = `lantern-${index}.png`;
      writeFileSync(join(home, picture), await flatPng(`#${(index + 16).toString(16)}5080`));
      return { id: `lantern-${index}`, kind: "prop", picture };
    }),
  );
  writeFileSync(project, JSON.stringify(PROJECT));
  writeFileSync(list, JSON.stringify({ pictures: rows }));
  return { world, home, project, list, rows };
}

const LONGEST_LIST = 50;

const asked = (project: string, list: string) => [
  "dense",
  "queue",
  "--project",
  project,
  "--list",
  list,
  "--revision",
  REVISION,
  "--hold",
];

const queueDense = (world: World, project: string, list: string, ...more: string[]) =>
  cliJson<{ added: string; assets: string[] }>(world, ...asked(project, list), ...more);

const refusedDense = (world: World, project: string, list: string, ...more: string[]) =>
  cli(world, ...asked(project, list), ...more);

test("dense queue holds a batch of both models for each picture and seed, and a dry run shows its machine and cost", async () => {
  const { world, home, project, list } = await listed();

  const queued = queueDense(world, project, list, "--seeds", "1,2");

  assert.equal(queued.code, 0, queued.stderr);
  assert.deepEqual(queued.report, { added: "dense-1", assets: ["lantern-0", "lantern-1", "lantern-2"] });
  const [entry] = readQueue(world.store);
  assert.equal(entry?.state, "stopped");
  assert.deepEqual(
    entry?.batch.stages.map(({ stage, needs, takes, gate, placement }) => ({ stage, needs, takes, gate, placement })),
    [1, 2].flatMap((seed) => [
      { stage: `trellis-2-seed-${seed}`, needs: [], takes: undefined, gate: "checks", placement: "rented" },
      {
        stage: `direct3d-v3-seed-${seed}`,
        needs: [`trellis-2-seed-${seed}`],
        takes: { [`trellis-2-seed-${seed}`]: ["coarse.glb"] },
        gate: "checks",
        placement: "rented",
      },
    ]),
  );
  assert.deepEqual(entry?.batch.stages[3]?.params, {
    model: "direct3d-v3",
    repository: "Comfy-Org/Direct3D-v3",
    revision: "d6b7eb5bc6ca5909b14d58597931144b80558d91",
    licence: "MIT; its DINOv3 image encoder: DINOv3 License",
    seed: 2,
    resolution: 1536,
    triangles: 200_000,
  });
  const bytes = readFileSync(join(home, "lantern-0.png"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = `references/${sha256.slice(0, 16)}.png`;
  assert.deepEqual(entry?.batch.assets[0]?.inputs?.["direct3d-v3-seed-2"], { "picture.png": { file, sha256 } });
  assert.deepEqual(readFileSync(join(world.store, "lantern-0", file)), bytes);
  const rental = entry?.batch.workers.dense?.rental;
  assert.deepEqual(rental?.secrets, undefined);
  assert.equal(rental?.max_job_seconds, 1200);
  assert.match(rental?.command?.at(-1) ?? "", new RegExp(REVISION));

  const dry = cliJson<DryRun>(world, "run", "--dry-run", "--batch", "dense-1");
  const [machine] = dry.report.rentals;
  assert.equal(machine?.gpu_type, "NVIDIA A40");
  assert.equal(machine?.jobs, 12);
  assert.equal(machine?.max_cost, 2);
  assert.equal(dry.report.projected_cost.toFixed(2), "0.84");
});

test("dense queue asks the machine to keep the full meshes only when the project says so", async () => {
  const { world, project, list } = await listed(1);
  const askedOf = (dense?: object) => {
    writeFileSync(project, JSON.stringify({ ...PROJECT, ...(dense ? { dense } : {}) }));
    const { report } = queueDense(world, project, list);
    const batch = readQueue(world.store).find((entry) => entry.batch.name === report.added)?.batch;
    return batch?.stages.map(({ params }) => params.leave_full_mesh);
  };

  assert.deepEqual(askedOf(), [undefined, undefined]);
  assert.deepEqual(askedOf({ leave_full_mesh: false }), [undefined, undefined]);
  assert.deepEqual(askedOf({ leave_full_mesh: true }), [true, true]);
});

test("dense queue takes the limit, the GPU, the resolution and the triangles it is given", async () => {
  const { world, project, list } = await listed(1);
  const options = ["--max-cost", "1.5", "--gpu", "NVIDIA L40S", "--resolution", "1024", "--triangles", "50000"];

  assert.equal(queueDense(world, project, list, ...options).code, 0);

  const batch = readQueue(world.store)[0]?.batch;
  assert.equal(batch?.workers.dense?.rental?.max_cost, 1.5);
  assert.equal(batch?.workers.dense?.rental?.gpu_type, "NVIDIA L40S");
  assert.deepEqual(
    batch?.stages.map(({ params }) => [params.seed, params.resolution, params.triangles]),
    [
      [1, 1024, 50_000],
      [1, 1024, 50_000],
    ],
  );
});

test("dense queue with TRELLIS.2 alone makes one stage per seed, and the dry run counts only its jobs", async () => {
  const { world, project, list } = await listed();

  const queued = queueDense(world, project, list, "--seeds", "1,2", "--models", "trellis-2");

  assert.equal(queued.code, 0, queued.stderr);
  assert.deepEqual(
    readQueue(world.store)[0]?.batch.stages.map(({ stage, needs, params }) => ({ stage, needs, model: params.model })),
    [1, 2].map((seed) => ({ stage: `trellis-2-seed-${seed}`, needs: [], model: "trellis-2" })),
  );
  const dry = cliJson<DryRun>(world, "run", "--dry-run", "--batch", "dense-1");
  assert.equal(dry.report.rentals[0]?.jobs, 6);
  assert.equal(dry.report.projected_cost.toFixed(2), "0.49");
});

test("dense queue asked for both models in any order runs TRELLIS.2 first", async () => {
  const { world, project, list } = await listed(1);

  assert.equal(queueDense(world, project, list, "--models", "direct3d-v3,trellis-2").code, 0);

  assert.deepEqual(
    readQueue(world.store)[0]?.batch.stages.map(({ stage }) => stage),
    ["trellis-2-seed-1", "direct3d-v3-seed-1"],
  );
});

for (const [what, options, says] of [
  ["a resolution neither model has", ["--resolution", "2048"], /--resolution takes 1024 or 1536/],
  ["a seed that is no whole number", ["--seeds", "1,x"], /--seeds takes whole numbers/],
  ["the same seed twice", ["--seeds", "2,2"], /--seeds takes whole numbers/],
  ["a triangle count of zero", ["--triangles", "0"], /--triangles takes a whole number/],
  ["Direct3D-V3 alone", ["--models", "direct3d-v3"], /direct3d-v3 needs the coarse mesh of trellis-2/],
  ["a model it does not know", ["--models", "trellis-2,made-up"], /--models takes trellis-2 or trellis-2,direct3d-v3/],
  ["the same model twice", ["--models", "trellis-2,trellis-2"], /--models takes .* each once/],
  ["no model", ["--models", ""], /--models takes trellis-2/],
  ["a limit of nothing", ["--max-cost", "0"], /--max-cost takes a number of USD above 0/],
] as const)
  test(`dense queue refuses ${what} and queues nothing`, async () => {
    const { world, project, list } = await listed(1);

    const refused = refusedDense(world, project, list, ...options);

    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, says);
    assert.deepEqual(readQueue(world.store), []);
  });

test("the longest list is one batch of one rental, and a run refuses it while its estimate is over the limit of the batch", async () => {
  const { world, project, list } = await listed(LONGEST_LIST);
  writeSettings(world, { enabled: true, ceiling: 100, agentCap: 100 });
  const plan = (batch: string) => cliJson<DryRun>(world, "run", "--dry-run", "--batch", batch).report;

  assert.equal(queueDense(world, project, list, "--models", "trellis-2").code, 0);
  const small = plan("dense-1");
  assert.equal(small.rentals.length, 1);
  assert.equal(small.rentals[0]?.jobs, LONGEST_LIST);
  assert.equal(small.projected_cost.toFixed(2), "3.02");
  assert.match(small.would_refuse ?? "", /max_cost|limit/);

  assert.equal(queueDense(world, project, list, "--models", "trellis-2", "--max-cost", "4").code, 0);
  assert.equal(plan("dense-2").would_refuse, null);
});

test("a list whose picture is not the pinned one, or that is too long, queues nothing and copies nothing", async () => {
  const { world, project, list, rows } = await listed(LONGEST_LIST + 1);
  assert.notEqual(refusedDense(world, project, list).code, 0);

  writeFileSync(list, JSON.stringify({ pictures: [{ ...rows[0], sha256: "0".repeat(64) }] }));
  const changed = refusedDense(world, project, list);

  assert.notEqual(changed.code, 0);
  assert.match(changed.stderr, /lantern-0: lantern-0\.png is [0-9a-f]{64}, the list pins 0{64}/);
  assert.deepEqual(readQueue(world.store), []);
  assert.equal(existsSync(join(world.store, "lantern-0")), false);
});

test("a picture keeps the time limit the list gives it, within bounds, and stays the same piece", async () => {
  const { world, project, list, rows } = await listed(2);
  const [first, second] = rows;
  const queue = (seconds: number) => {
    writeFileSync(list, JSON.stringify({ pictures: [{ ...first, longest_seconds: seconds }, second] }));
    return refusedDense(world, project, list);
  };

  for (const seconds of [59, 901]) assert.notEqual(queue(seconds).code, 0, String(seconds));
  assert.equal(readQueue(world.store).length, 0);

  assert.equal(queue(750).code, 0);
  const assets = readQueue(world.store)[0]?.batch.assets;
  assert.deepEqual(
    assets?.map(({ longest_seconds, params }) => ({ longest_seconds, params })),
    [
      { longest_seconds: 750, params: {} },
      { longest_seconds: undefined, params: {} },
    ],
  );
});

test("dense shapes an agent queues over its cap are queued with a warning, and held ones without", async () => {
  const { world, project, list } = await listed(1);
  world.env.FLEET_TASK = "made-up-task";
  const unheld = asked(project, list).filter((option) => option !== "--hold");

  const queued = cliJson<{ added: string; warning?: string }>(world, ...unheld);

  assert.equal(queued.code, 0, queued.stderr);
  assert.match(
    queued.report.warning ?? "",
    /would be refused at the start: .*agent cap.*a person can start it on the page/,
  );
  assert.deepEqual(
    readQueue(world.store).map(({ batch, state }) => [batch.name, state]),
    [[queued.report.added, "queued"]],
  );
  const held = cliJson<{ warning?: string }>(world, ...asked(project, list));
  assert.deepEqual([held.code, held.report.warning], [0, undefined]);
});
