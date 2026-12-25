import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decodeRgb } from "../src/image/pixels.ts";
import { readFindings } from "../src/runner/findings.ts";
import { Refusal } from "../src/runner/queue.ts";
import { facesOpposite } from "../src/workers/klein/facing.ts";
import { KLEIN_TOOL, KLEIN_VARIANTS, kleinBatch, type KleinAsset } from "../src/workers/klein/index.ts";
import { readManifestJson, type World } from "../test/runner/support.ts";
import { type JobResult, PROFILE, queue, run, world as newWorld } from "./support.ts";

const STYLE = PROFILE.style.concept;
const asset = (id: string, more: Partial<KleinAsset> = {}): KleinAsset => ({
  id,
  kind: "hero",
  prompt: `One ${id}, facing the viewer`,
  seed: 7,
  style: STYLE,
  ...more,
});

type Stored = ReturnType<typeof readManifestJson>["rounds"][string]["stages"][string] & {
  metrics: Record<string, unknown>;
  checks?: { passed: boolean; value: number; limit: number; message: string }[];
};

const recordOf = (world: World, id: string, stage: string, round = "r1") =>
  readManifestJson(world, id).rounds[round]?.stages[stage] as Stored;

const sha256OfFile = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const pictureOf = (world: World, id: string, path: string) =>
  decodeRgb(readFileSync(join(world.store, id, path)), path);

const noOwnerGate = { gates: { concept: "checks", views: "checks" } } as const;

test("a batch of concept and views jobs gives rounds with sha256, provenance and metrics, and the worker loads the model once for each batch it is sent", async () => {
  const { world, worker } = await newWorld();
  queue(
    world,
    kleinBatch({
      name: "first",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      profile: PROFILE,
      assets: [asset("hero")],
      stages: "concept",
      ...noOwnerGate,
    }),
  );
  assert.deepEqual((await run(world)).failed, []);

  queue(
    world,
    kleinBatch({
      name: "second",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      profile: PROFILE,
      assets: [asset("hero"), asset("sword", { seed: 11 })],
      ...noOwnerGate,
    }),
  );
  const report = await run(world);
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.batches, [
    { name: "first", state: "done" },
    { name: "second", state: "done" },
  ]);

  const keyOf = (id: string, stage: string) => recordOf(world, id, stage).job_key;
  const status = await worker.status();
  assert.deepEqual(
    status.batches.map((batch) => batch.jobs),
    [
      [keyOf("hero", "concept")],
      [keyOf("hero", "views-draw"), keyOf("sword", "concept")],
      [keyOf("sword", "views-draw")],
    ],
    "the views job of one asset and the concept job of another are sent together",
  );
  for (const batch of status.batches) assert.deepEqual(batch.loads, { encoder: 1, denoiser: 1 });

  const concept = recordOf(world, "sword", "concept");
  assert.equal(concept.state, "checked");
  assert.deepEqual(Object.keys(concept.outputs), ["concept/r1/concept.png"]);
  assert.equal(
    concept.outputs["concept/r1/concept.png"],
    sha256OfFile(join(world.store, "sword", "concept", "r1", "concept.png")),
  );
  assert.deepEqual(concept.provenance, {
    model_revision: "stand-in@1/klein-base-4b",
    tool_versions: concept.provenance.tool_versions,
    seed: 11,
    assetgen_commit: "testcommit",
  });
  assert.equal(concept.params.variant, "default");
  assert.equal(concept.metrics.variant, "default");
  assert.equal(concept.metrics.draws, 1);
  assert.equal(concept.metrics.jobs_in_batch, 2);
  assert.equal(typeof concept.metrics.draw_seconds, "number");

  const drawn = recordOf(world, "sword", "views-draw");
  assert.deepEqual(Object.keys(drawn.outputs).sort(), [
    "views-draw/r1/concept_back.png",
    "views-draw/r1/concept_left.png",
    "views-draw/r1/concept_right.png",
  ]);
  assert.equal(drawn.provenance.seed, 12, "the views are drawn with the seed after the concept's");
  const views = recordOf(world, "sword", "views");
  assert.equal(views.state, "checked");
  assert.deepEqual(views.outputs["views/r1/concept_left.png"], drawn.outputs["views-draw/r1/concept_left.png"]);
  assert.equal(views.metrics.right_redraws, 0);
  assert.equal(views.checks?.[0]?.passed, true);

  const result = (await worker.get(`/jobs/${keyOf("sword", "views-draw")}`)) as JobResult;
  const samples = result.gpu_samples ?? [];
  assert.ok(samples.length > 0, "the result carries GPU samples");
  assert.ok(samples.every((sample) => sample.seconds > 0 && ["load", "compute", "io"].includes(sample.phase)));
  assert.ok(
    Math.abs(samples.reduce((sum, sample) => sum + sample.seconds, 0) - (drawn.metrics.seconds as number)) < 0.5,
    "the samples cover the job's time",
  );
});

const sameWay = {
  ...PROFILE,
  view_wording: { right: "Show this subject so that it faces the left edge of the image." },
};

test("left and right views that face the same way are redrawn up to the configured count, then a finding is opened", async () => {
  const { world, worker } = await newWorld();
  queue(
    world,
    kleinBatch({
      name: "b1",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      assets: [asset("hero")],
      profile: sameWay,
      ...noOwnerGate,
    }),
  );
  const report = await run(world);
  assert.deepEqual(report.failed, []);

  const views = recordOf(world, "hero", "views");
  assert.equal(views.state, "produced", "the stage stops before checked");
  assert.equal(views.metrics.right_redraws, 2);
  assert.equal(views.metrics.sides_face_opposite, false);
  assert.deepEqual(
    views.checks?.map((check) => [check.passed, check.value, check.limit]),
    [[false, 2, 2]],
  );

  const status = await worker.status();
  assert.equal(status.batches.length, 4, "the concept, the views and two redraws");
  assert.deepEqual(
    status.batches.slice(2).map((batch) => batch.jobs),
    [[views.job_key], [views.job_key]],
  );
  const drawn = recordOf(world, "hero", "views-draw");
  assert.notEqual(
    views.outputs["views/r1/concept_right.png"],
    drawn.outputs["views-draw/r1/concept_right.png"],
    "the right view kept is the last redraw",
  );
  assert.equal(views.outputs["views/r1/concept_back.png"], drawn.outputs["views-draw/r1/concept_back.png"]);

  const findings = readFindings(world.store).findings;
  assert.equal(findings.length, 1);
  assert.deepEqual(
    { ...findings[0], id: "", at: "", what: "" },
    {
      id: "",
      asset: "hero",
      round: "r1",
      stage: "views",
      source: "check",
      severity: "major",
      status: "open",
      what: "",
      at: "",
    },
  );
  assert.match(findings[0]?.what ?? "", /concept_left\.png and concept_right\.png face the same way after 2 redraws/);
  assert.deepEqual(
    report.waiting.map((waiting) => `${waiting.asset}/${waiting.stage}`),
    ["hero/views"],
  );
  assert.deepEqual(report.batches, [{ name: "b1", state: "waiting" }]);

  const again = await run(world);
  assert.equal(again.ran, 0, "a stage stopped by a check is not drawn again");
  assert.equal((await worker.status()).batches.length, 4);
  assert.equal(readFindings(world.store).findings.length, 1);
});

test("a redraw that turns the right view ends the loop with no finding", async () => {
  const { world, worker } = await newWorld();
  const turnsOnTheSecondSeed = {
    ...PROFILE,
    view_wording: { right: "Show its right side. [stand-in faces left until seed 9]" },
  };
  queue(
    world,
    kleinBatch({
      name: "b1",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      assets: [asset("hero", { seed: 7 })],
      profile: turnsOnTheSecondSeed,
      ...noOwnerGate,
    }),
  );
  const report = await run(world);
  assert.deepEqual(report.failed, []);

  const views = recordOf(world, "hero", "views");
  assert.equal(views.state, "checked");
  assert.equal(views.metrics.right_redraws, 1);
  assert.equal(views.metrics.sides_face_opposite, true);
  assert.equal(
    facesOpposite(
      pictureOf(world, "hero", "views/r1/concept_left.png"),
      pictureOf(world, "hero", "views/r1/concept_right.png"),
    ),
    true,
  );
  assert.equal(readFindings(world.store).findings.length, 0);
  assert.deepEqual(report.batches, [{ name: "b1", state: "done" }]);
});

test("the worker declares the tool, the model revision and the variants the core registers it with", async () => {
  const { worker } = await newWorld();
  assert.deepEqual(await worker.get("/variants"), {
    tool: KLEIN_TOOL,
    model_revision: "stand-in@1",
    variants: KLEIN_VARIANTS,
  });
});

test("the final tier is defined and refused on a local card no variant fits, before the worker is asked", async () => {
  const { world, worker } = await newWorld();
  queue(
    world,
    kleinBatch({
      name: "b1",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      profile: PROFILE,
      assets: [asset("hero")],
      stages: "concept",
      tier: "final",
      ...noOwnerGate,
    }),
  );
  const report = await run(world);
  assert.deepEqual(
    report.failed.map((failure) => `${failure.asset}/${failure.stage}`),
    ["hero/concept-final"],
  );
  assert.match(
    report.failed[0]?.error ?? "",
    /the worker klein variant full needs 13312 MiB of VRAM, the local card has 8192/,
  );
  const final = recordOf(world, "hero", "concept-final");
  assert.deepEqual(
    [final.params.variant, final.params.width, final.params.height, final.params.steps],
    ["full", 1152, 1536, 8],
  );
  assert.equal((await worker.status()).batches.length, 1, "only the draft was drawn");
});

test("a rented placement is refused while the klein worker has no rental block", async () => {
  const { world, worker } = await newWorld();
  assert.throws(
    () =>
      queue(
        world,
        kleinBatch({
          name: "b1",
          project: "Fixture",
          round: "r1",
          url: worker.url,
          profile: PROFILE,
          assets: [asset("hero")],
          placement: "rented",
        }),
      ),
    (error: unknown) => error instanceof Refusal && /worker klein has no rental block/.test(error.message),
  );
});

test("a job whose params break the klein-params schema fails with the field named, and the others of its batch are drawn", async () => {
  const { world, worker } = await newWorld();
  const batch = kleinBatch({
    name: "b1",
    project: "Fixture",
    round: "r1",
    url: worker.url,
    profile: PROFILE,
    assets: [asset("hero"), asset("sword")],
    stages: "concept",
    ...noOwnerGate,
  });
  (batch.assets[0] as { params: Record<string, Record<string, unknown>> }).params.concept = {
    ...batch.assets[0]?.params.concept,
    width: 100,
  };
  queue(world, batch);
  const report = await run(world);
  assert.deepEqual(
    report.failed.map((failure) => failure.asset),
    ["hero"],
  );
  assert.match(report.failed[0]?.error ?? "", /klein-params schema: \/width 100 is not a multiple of 16/);
  assert.equal(recordOf(world, "sword", "concept").state, "checked");
});

for (const [fault, marker] of [
  ["StandInBroke", "[stand-in breaks]"],
  ["RuntimeError", "[stand-in out of memory]"],
] as const)
  test(`a draw that fails with ${fault} names the model it was asked for, and a refused job names none`, async () => {
    const { world, worker } = await newWorld();
    const batch = kleinBatch({
      name: "b1",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      profile: PROFILE,
      assets: [asset("hero"), asset("sword")],
      stages: "concept",
      ...noOwnerGate,
    });
    const [broken, refused] = batch.assets as { params: Record<string, Record<string, unknown>> }[];
    assert.ok(broken && refused);
    const draws = (broken.params.concept?.draws ?? []) as object[];
    broken.params.concept = {
      ...broken.params.concept,
      model: "klein-4b",
      draws: draws.map((draw) => ({ ...draw, prompt: marker })),
    };
    refused.params.concept = { ...refused.params.concept, width: 100 };
    queue(world, batch);
    const report = await run(world);
    assert.match(report.failed.find((job) => job.asset === "hero")?.error ?? "", new RegExp(fault));
    assert.equal(recordOf(world, "hero", "concept").provenance.model_revision, "stand-in@1/klein-4b");
    assert.equal(recordOf(world, "sword", "concept").provenance.model_revision, null);
  });

test("the memory the worker keeps on the card after drawing the views does not hold the views stage", async () => {
  const { world, worker } = await newWorld();
  const { pids } = (await worker.get("/gpu")) as { pids: number[] };
  queue(
    world,
    kleinBatch({
      name: "b1",
      project: "Fixture",
      round: "r1",
      url: worker.url,
      profile: PROFILE,
      assets: [asset("hero")],
      ...noOwnerGate,
    }),
  );
  const theWorkersContext = async () => ({
    total_vram_mib: 8192,
    users: pids.map((pid) => ({ pid, name: "python", used_mib: 420 })),
  });
  const report = await run(world, theWorkersContext);
  assert.deepEqual(report.waiting, []);
  assert.deepEqual(report.batches, [{ name: "b1", state: "done" }]);
});

test("the views stage refuses to redraw when the runner holds no GPU lock for it", async () => {
  const { world, worker } = await newWorld();
  const batch = kleinBatch({
    name: "b1",
    project: "Fixture",
    round: "r1",
    url: worker.url,
    assets: [asset("hero")],
    profile: sameWay,
    ...noOwnerGate,
  });
  (batch.workers.views as { variants: Record<string, { min_vram_mib: number }> }).variants = {
    default: { min_vram_mib: 0 },
    full: { min_vram_mib: 0 },
  };
  queue(world, batch);
  const report = await run(world);
  assert.deepEqual(
    report.failed.map((failure) => `${failure.asset}/${failure.stage}`),
    ["hero/views"],
  );
  assert.match(
    report.failed[0]?.error ?? "",
    /the views stage redraws on the GPU and the runner holds no GPU lock for it/,
  );
});

test("a draw that names its own seed is drawn with it, so one job can draw one prompt with two seeds", async () => {
  const { world, worker } = await newWorld();
  const batch = kleinBatch({
    name: "b1",
    project: "Fixture",
    round: "r1",
    url: worker.url,
    profile: PROFILE,
    assets: [asset("hero")],
    stages: "concept",
    ...noOwnerGate,
  });
  const params = batch.assets[0]?.params as Record<string, { draws: { output: string; seed?: number }[] }>;
  const [draw] = params.concept?.draws ?? [];
  if (!draw) throw new Error("the concept job has no draw");
  params.concept = {
    ...params.concept,
    draws: [
      { ...draw, output: "seed-1.png" },
      { ...draw, output: "seed-2.png", seed: 8 },
    ],
  };
  queue(world, batch);
  const report = await run(world);
  assert.deepEqual(report.failed, []);
  const { outputs } = recordOf(world, "hero", "concept");
  assert.notEqual(outputs["concept/r1/seed-1.png"], outputs["concept/r1/seed-2.png"]);
});

test("a redraw of a view draws with the model of its views job", async () => {
  const { world, worker } = await newWorld();
  const turnsOnTheSecondSeed = {
    ...PROFILE,
    view_wording: { right: "Show its right side. [stand-in faces left until seed 9]" },
  };
  const spec = kleinBatch({
    name: "b1",
    project: "Fixture",
    round: "r1",
    url: worker.url,
    assets: [asset("hero", { seed: 7 })],
    profile: turnsOnTheSecondSeed,
    ...noOwnerGate,
  });
  for (const params of Object.values(spec.assets[0]?.params ?? {})) (params as { model?: string }).model = "klein-4b";
  queue(world, spec);
  assert.deepEqual((await run(world)).failed, []);
  const views = recordOf(world, "hero", "views");
  assert.equal(views.metrics.right_redraws, 1);
  assert.equal(views.provenance.model_revision, "stand-in@1/klein-4b");
});
