import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { countRefused, problemOf } from "../src/pipeline-track.ts";
import { thurcast } from "./command-support.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";

type Step = { name: string; counts: Record<string, number>; blocked: string[]; shown?: { asset: string }[] };
type Paths = { paths: { steps: Step[] }[] };
type Track = Paths & {
  failed: number;
  refused: number;
  firstProblems: { name: string; failure: { asset: string; error: string } }[];
};
type Steps = { assets: { id: string; runs: { batch: string }[] }[]; batches: { name: string }[] };

let dashboard: RunningDashboard;
let config: string;
let world: World;

before(async () => {
  world = makeWorld();
  const cracks = { id: "chest", kind: "prop", params: { fold: { fail: "the mesh has a hole" } } };
  addBatch(world, batch(world, "mugs-1", ["mug", "jug"], [stage("concept", { gate: "owner" })]));
  const alsoCracks = { ...cracks, id: "trunk" };
  addBatch(
    world,
    batch(world, "boxes-1", ["crate", cracks, alsoCracks], [stage("fold"), stage("crease", { needs: ["fold"] })]),
  );
  cli(world, "run");
  config = join(tempDir("dashboard-track"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  dashboard = await startDashboard(["--config", config]);
});

after(() => dashboard?.server.kill());

const ask = (path: string) => fetch(`${dashboard.base}/p/demo/api/${path}`);
const read = async <Report>(path: string) => (await (await ask(path)).json()) as Report;
const stepsOf = ({ paths }: Paths) => new Map(paths.flatMap(({ steps }) => steps).map((step) => [step.name, step]));
const named = ({ assets }: Steps) => assets.map(({ id }) => id).sort();

test("the summary says what the track, the next decision and the first use show", async () => {
  const summary = await read<{ assets: number; neverRun: number; track: Track; next: { asset: string } }>("summary");
  assert.deepEqual([summary.assets, summary.neverRun, summary.next.asset], [5, 0, "mug"]);
  const steps = stepsOf(summary.track);
  assert.equal(steps.get("fold")?.counts.failed, 2);
  assert.deepEqual(steps.get("crease")?.blocked, ["fold is not produced yet"]);
  assert.equal(steps.get("concept")?.counts["waiting-for-you"], 2);
  assert.ok([...steps.values()].every(({ shown }) => shown === undefined));
  const [problem] = summary.track.firstProblems;
  assert.deepEqual(
    [summary.track.failed, summary.track.refused, problem?.name, problem?.failure.asset, problem?.failure.error],
    [2, 0, "boxes-1", "chest", "the mesh has a hole"],
  );
});

test("the track counts the failed jobs that thurcast status lists", async () => {
  const { track } = await read<{ track: Track }>("summary");
  const status = JSON.parse(thurcast({ world, config }, "status").stdout) as { failed: unknown[] };
  assert.equal(track.failed, status.failed.length);
  const atTheSteps = [...stepsOf(track).values()].reduce((sum, { counts }) => sum + (counts["failed"] ?? 0), 0);
  assert.equal(track.failed, atTheSteps);
});

test("a live update carries only the first line of a refusal and of an error", () => {
  const refused = { name: "rugs-1", standing: "refused", reason: "the loom is broken\n  at the shed" } as const;
  assert.equal(problemOf(refused).reason, "the loom is broken");
  const failure = { asset: "mat", step: "weave", kind: "stage", error: "a hole\n  in row 3", others: 0 } as const;
  assert.equal(problemOf({ ...refused, failure }).failure?.error, "a hole");
  assert.equal(countRefused([refused, refused, { standing: "failed" }]), 2);
});

test("the paths name the few assets the track draws, and a stage in full names them all", async () => {
  const pictures = await read<Paths & { answers: object }>("paths?pictures");
  const steps = stepsOf(pictures);
  assert.deepEqual(Object.keys(pictures.paths[0] ?? {}), ["steps"]);
  assert.deepEqual(Object.keys(pictures.answers), ["finished"]);
  assert.deepEqual(
    steps.get("concept")?.shown?.map(({ asset }) => asset),
    ["jug", "mug"],
  );
  assert.deepEqual(await read("workflow/graph?row=batch-a"), { id: "batch-a", assets: ["jug", "mug"] });
  assert.equal((await ask("workflow/graph?row=nowhere")).status, 404);
});

test("the steps can be asked by step name, batch and state", async () => {
  const failed = await read<Steps>("steps?stage=fold&state=failed");
  assert.deepEqual(named(failed), ["chest", "trunk"]);
  assert.deepEqual(
    failed.batches.map(({ name }) => name),
    ["boxes-1"],
  );
  assert.deepEqual(named(await read<Steps>("steps?stage=fold&stage=crease&batch=boxes-1")), [
    "chest",
    "crate",
    "trunk",
  ]);
  assert.deepEqual(named(await read<Steps>("steps?stage=fold&batch=mugs-1")), []);
  assert.deepEqual(named(await read<Steps>("steps?state=waiting-for-you")), ["jug", "mug"]);
});

async function firstUpdate() {
  const stream = await ask("../events");
  let received = "";
  for await (const chunk of stream.body ?? []) {
    received += Buffer.from(chunk).toString("utf8");
    if (received.includes("\n\n")) break;
  }
  return JSON.parse(received.slice(received.indexOf("data: ") + "data: ".length, received.indexOf("\n\n"))) as {
    summary: { track: Track; next?: { asset: string } };
    pipelineVersion: number;
  };
}

async function write(path: string, body: object) {
  const sent = await fetch(`${dashboard.base}/p/demo/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: dashboard.base },
    body: JSON.stringify(body),
  });
  assert.equal(sent.status, 200, await sent.text());
}

test("a page opened right after a pipeline is saved is not sent the rows of the version before it", async () => {
  const before = await firstUpdate();
  const { version, pipeline } = await read<{ version: number; pipeline: { stages: { id: string }[] } }>("pipeline");
  const gate = pipeline.stages.findIndex(({ id }) => id === "gate-2");
  const stages = pipeline.stages.toSpliced(gate, 2, ...pipeline.stages.slice(gate, gate + 2).reverse());
  await write("pipeline", { base: version, pipeline: { ...pipeline, stages } });
  const after = await firstUpdate();
  assert.equal(after.pipelineVersion, before.pipelineVersion + 1);
  assert.deepEqual(after.summary.track, (await read<typeof after.summary>("summary")).track);
});

test("a live update sent right after a review is not the one shared before it", async () => {
  const before = await firstUpdate();
  await write("stage-reviews", { asset: "mug", round: "r1", stage: "concept", decision: "approved", comment: "" });
  const fresh = await read<typeof before.summary>("summary");
  assert.deepEqual([before.summary.next?.asset, fresh.next?.asset], ["mug", "jug"]);
  assert.deepEqual((await firstUpdate()).summary.next, fresh.next);
});
