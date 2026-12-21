import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { stepsReport } from "../src/steps.ts";
import { ceilingWarning, DEFAULT_WORKFLOW, workflowOf, workflowReport, workflowSpec } from "../src/workflow.ts";
import { workflowGraph } from "../src/workflow-graph.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";

const approve = (world: World, asset: string, name: string) => {
  const outputs = readManifestJson(world, asset).rounds.r1?.stages[name]?.outputs ?? {};
  review(world, [{ asset, stage: name, decision: "approved", outputs }]);
};

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const rental = (world: World, name: string, more: object) =>
  writeJson(join(world.store, "_pipeline", "rentals", "instances", `${name}.json`), {
    version: 2,
    name,
    provider: "runpod",
    id: `pod-${name}`,
    batch: "b1",
    round: "r1",
    worker: "fake",
    gpu_type: "NVIDIA A40",
    gpu_count: 1,
    price_per_hour: 36,
    projected_seconds: 600,
    created_at: new Date(Date.now() - 3_600_000).toISOString(),
    running_at: new Date(Date.now() - 3_540_000).toISOString(),
    jobs: [],
    sampled: [],
    ...more,
  });

describe("the workflow: where each asset stands and what waits on the user", () => {
  let world: World;
  const position = (asset: string) => workflowReport(world.store).assets.find((a) => a.asset === asset);

  before(() => {
    world = makeWorld();
    const spec = batch(
      world,
      "b1",
      ["kettle", "lamp", "stool", { id: "crate", kind: "prop", params: { concept: { fail: "out of memory" } } }],
      [
        stage("preview", { gate: "owner", params: { files: ["design.png"] } }),
        stage("concept", { needs: ["preview"], params: { files: ["seed-1.png", "seed-2.png"] } }),
        stage("cutout", { needs: ["concept"], gate: "owner", params: { files: ["seed-1.png", "seed-2.png"] } }),
        stage("shape", { needs: ["cutout"], params: { files: ["model.glb"] } }),
        stage("retopo", { needs: ["shape"], params: { files: ["low.glb"] } }),
      ],
    );
    assert.equal(addBatch(world, spec).code, 0);
    cli(world, "run");
    for (const asset of ["lamp", "stool", "crate"]) approve(world, asset, "preview");
    cli(world, "run");
    approve(world, "stool", "cutout");
    cli(world, "run");
    writeJson(join(world.store, "_pipeline", "settings.json"), { rentals: { enabled: true, ceiling: 50 } });
    rental(world, "a", { stages: ["concept"], deleted_at: new Date(Date.now() - 3_000_000).toISOString() });
    rental(world, "b", { stages: ["shape"], deleted_at: null });
  });

  test("each asset is in the lane and at the position of its run", () => {
    const report = workflowReport(world.store);
    const at = (asset: string) => {
      const found = report.assets.find((a) => a.asset === asset);
      return found && { lane: found.lane, stage: found.stage, status: found.status, gate: found.gate };
    };
    assert.deepEqual(at("kettle"), { lane: "previews", stage: "preview", status: "waits-on-user", gate: "gate-1" });
    assert.deepEqual(at("lamp"), { lane: "cutout", stage: "cutout", status: "waits-on-user", gate: "gate-2" });
    assert.deepEqual(at("crate"), { lane: "batch-a", stage: "concept", status: "failed", gate: undefined });
    assert.deepEqual(at("stool"), { lane: null, stage: null, status: "done", gate: undefined });
  });

  test("an asset with two unpicked seeds waits on the user at gate 2", () => {
    const gate2 = workflowReport(world.store).gates.find((gate) => gate.id === "gate-2");
    assert.deepEqual(
      gate2?.waiting.map(({ asset, stage, candidates }) => ({ asset, stage, candidates })),
      [{ asset: "lamp", stage: "cutout", candidates: 2 }],
    );
    const gate1 = workflowReport(world.store).gates.find((gate) => gate.id === "gate-1");
    assert.deepEqual(
      gate1?.waiting.map((w) => w.asset),
      ["kettle"],
    );
  });

  test("lanes no batch uses are planned; the rented lanes carry their pods and cost against the ceiling", () => {
    const report = workflowReport(world.store);
    const lane = (id: string) => report.lanes.find((l) => l.id === id);
    assert.equal(lane("adapters")?.built, false);
    assert.equal(lane("cpu")?.built, true);
    assert.deepEqual(
      lane("batch-a")?.rentals.map((r) => [r.name, r.state]),
      [["a", "deleted"]],
    );
    assert.deepEqual(
      lane("batch-b")?.rentals.map((r) => [r.name, r.state]),
      [["b", "running"]],
    );
    assert.equal(report.rentals.ceiling, 50);
    assert.ok(report.rentals.spent > 40, `spent ${report.rentals.spent}`);
    assert.equal(report.rentals.warning, true, "past 80 % of the ceiling");
    assert.equal(lane("previews")?.rounds, 1);
  });

  test("a void approval moves the asset back to its gate", () => {
    assert.equal(position("stool")?.status, "done");
    writeFileSync(join(world.store, "stool", "cutout", "r1", "seed-1.png"), "changed by hand");
    assert.deepEqual(
      { stage: position("stool")?.stage, status: position("stool")?.status, gate: position("stool")?.gate },
      { stage: "cutout", status: "waits-on-user", gate: "gate-2" },
    );
  });
});

test("a store that is not a runner store has every lane planned and no asset", () => {
  const world = makeWorld({ initialised: false });
  const report = workflowReport(world.store);
  assert.equal(report.runner, false);
  assert.deepEqual(report.assets, []);
  assert.ok(report.lanes.every((lane) => !lane.built));
});

test("lane names and gates come from the project config, the rest from the defaults", () => {
  const spec = workflowSpec({ lanes: [{ id: "draw", label: "Drawing", place: "home", stages: ["concept"] }] });
  assert.deepEqual(
    spec.lanes.map((lane) => lane.id),
    ["draw"],
  );
  assert.deepEqual(spec.gates, DEFAULT_WORKFLOW.gates);
});

test("a gate that waits in an earlier batch still holds the asset, whatever its later batch did", () => {
  const world = makeWorld();
  const first = batch(world, "b1", ["vase"], [stage("preview", { gate: "owner", params: { files: ["design.png"] } })]);
  const later = batch(world, "b2", ["vase"], [stage("train", { params: { files: ["adapter.bin"] } })]);
  assert.equal(addBatch(world, first).code, 0);
  assert.equal(addBatch(world, later).code, 0);
  cli(world, "run");
  const vase = workflowReport(world.store).assets.find((a) => a.asset === "vase");
  assert.deepEqual([vase?.batch, vase?.status, vase?.gate], ["b1", "waits-on-user", "gate-1"]);
});

test("the ceiling warning starts past 80 % and never fires with no ceiling to spend", () => {
  assert.equal(ceilingWarning(80, 100), false);
  assert.equal(ceilingWarning(80.5, 100), true);
  assert.equal(ceilingWarning(0, 0), false);
  assert.equal(ceilingWarning(5, null), false);
});

test("a picked design waits for a rental at the project's first stage after the previews, whatever its name", () => {
  const world = makeWorld();
  const previews = batch(
    world,
    "b1",
    ["vase"],
    [stage("preview", { gate: "owner", params: { files: ["design.png"] } })],
  );
  assert.equal(addBatch(world, previews).code, 0);
  cli(world, "run");
  approve(world, "vase", "preview");
  const configured = {
    lanes: [
      { id: "previews", label: "Previews", place: "home" as const, stages: ["preview"] },
      { id: "drawing", label: "Drawing", place: "rented" as const, stages: ["sketch", "turnaround"] },
    ],
  };
  const report = stepsReport(world.store);
  const vase = workflowOf(report, workflowSpec(configured)).assets.find((a) => a.asset === "vase");
  assert.deepEqual([vase?.status, vase?.lane], ["waits-on-rental", "drawing"]);
  const sketch = workflowGraph(report, workflowSpec(configured)).nodes.find((n) => n.id === "sketch");
  assert.deepEqual([sketch?.counts.blocked, sketch?.blocked], [1, ["rentals off"]]);
});

test("a picked design waits at the stage after the previews even when both share a lane", () => {
  const world = makeWorld();
  const previews = batch(
    world,
    "b1",
    ["vase"],
    [stage("preview", { gate: "owner", params: { files: ["design.png"] } })],
  );
  assert.equal(addBatch(world, previews).code, 0);
  cli(world, "run");
  approve(world, "vase", "preview");
  const configured = {
    lanes: [
      { id: "studio", label: "Studio", place: "home" as const, stages: ["brief", "preview", "sketch"] },
      { id: "drawing", label: "Drawing", place: "rented" as const, stages: ["turnaround"] },
    ],
  };
  const nodes = workflowGraph(stepsReport(world.store), workflowSpec(configured)).nodes;
  assert.deepEqual(
    ["brief", "preview", "sketch"].map((id) => nodes.find((n) => n.id === id)?.counts.blocked),
    [0, 0, 1],
  );
});
