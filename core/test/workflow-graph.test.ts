import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { pathsOf } from "../src/paths.ts";
import { stepsReport } from "../src/steps.ts";
import { DEFAULT_WORKFLOW, workflowSpec } from "../src/workflow.ts";
import { neverRan, stepChip, workflowGraph } from "../src/workflow-graph.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";

const approve = (world: World, asset: string, name: string) => {
  const outputs = readManifestJson(world, asset).rounds.r1?.stages[name]?.outputs ?? {};
  review(world, [{ asset, stage: name, decision: "approved", outputs }]);
};

describe("the workflow graph: the stages a project uses, and how they flow", () => {
  let world: World;
  const USED = ["preview", "concept", "cutout", "shape", "retopo"];
  const usedOnly = {
    gates: DEFAULT_WORKFLOW.gates,
    lanes: DEFAULT_WORKFLOW.lanes.map((lane) => ({ ...lane, stages: lane.stages.filter((s) => USED.includes(s)) })),
  };
  const graph = () => workflowGraph(stepsReport(world.store), usedOnly);
  const node = (id: string) => graph().nodes.find((n) => n.id === id);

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
  });

  test("the nodes follow the flow, with a user gate after the stage it approves", () => {
    assert.deepEqual(
      graph().nodes.map((n) => [n.id, n.kind]),
      [
        ["preview", "stage"],
        ["gate-1", "user gate"],
        ["concept", "rented batch"],
        ["cutout", "stage"],
        ["gate-2", "user gate"],
        ["shape", "rented batch"],
        ["retopo", "stage"],
      ],
    );
  });

  test("the edges are the flow, through the gates", () => {
    assert.deepEqual(
      graph().edges.map((e) => `${e.from}>${e.to}`),
      ["preview>gate-1", "gate-1>concept", "concept>cutout", "cutout>gate-2", "gate-2>shape", "shape>retopo"],
    );
  });

  test("a stage runs on a rental when its lane is rented, else locally", () => {
    assert.deepEqual(
      graph().nodes.map((n) => n.runs),
      ["local", "local", "rental", "local", "local", "rental", "local"],
    );
  });

  test("the counts say how many assets are where, and why one is blocked", () => {
    assert.deepEqual(node("preview")?.counts, {
      queued: 0,
      "waiting-for-you": 0,
      running: 0,
      done: 4,
      failed: 0,
      blocked: 0,
    });
    assert.deepEqual(node("gate-1")?.counts, {
      queued: 0,
      "waiting-for-you": 1,
      running: 0,
      done: 3,
      failed: 0,
      blocked: 0,
    });
    assert.deepEqual(node("concept")?.counts, {
      queued: 0,
      "waiting-for-you": 0,
      running: 0,
      done: 2,
      failed: 1,
      blocked: 1,
    });
    assert.deepEqual(node("gate-2")?.counts, {
      queued: 0,
      "waiting-for-you": 1,
      running: 0,
      done: 1,
      failed: 0,
      blocked: 2,
    });
    assert.deepEqual(node("shape")?.counts, {
      queued: 0,
      "waiting-for-you": 0,
      running: 0,
      done: 1,
      failed: 0,
      blocked: 3,
    });
    assert.ok(node("concept")?.blocked.some((reason) => /preview/.test(reason)));
    assert.deepEqual(node("preview")?.blocked, []);
  });

  test("a node lists the assets at it with their state", () => {
    assert.deepEqual(
      node("gate-1")?.assets.map((a) => [a.asset, a.state, a.batch]),
      [
        ["kettle", "waiting-for-you", "b1"],
        ["crate", "done", "b1"],
        ["lamp", "done", "b1"],
        ["stool", "done", "b1"],
      ],
    );
  });

  test("a stage the project's lanes do not name is absent", () => {
    const ids = graph().nodes.map((n) => n.id);
    for (const unused of ["train", "evaluate", "texture", "bake", "views"]) assert.ok(!ids.includes(unused));
  });

  test("a stage of the pipeline that no batch ran is a planned node after the stage before it", () => {
    const full = workflowGraph(stepsReport(world.store), workflowSpec());
    const planned = full.nodes.filter((n) => n.planned).map((n) => n.id);
    for (const id of ["views", "winner", "texture", "bake", "train"]) assert.ok(planned.includes(id), id);
    assert.ok(!planned.includes("concept"));
    assert.ok(full.edges.some((e) => e.from === "shape" && e.to === "winner"));
    assert.deepEqual(full.nodes.find((n) => n.id === "texture")?.counts, {
      queued: 0,
      "waiting-for-you": 0,
      running: 0,
      done: 0,
      failed: 0,
      blocked: 0,
    });
    assert.equal(node("concept")?.planned, false);
  });

  test("an asset that picked its design and waits for a rental shows on the batch A node", () => {
    const rented = makeWorld();
    const only = batch(
      rented,
      "p1",
      ["vase"],
      [stage("preview", { gate: "owner", params: { files: ["design.png"] } })],
    );
    assert.equal(addBatch(rented, only).code, 0);
    cli(rented, "run");
    approve(rented, "vase", "preview");
    cli(rented, "run");
    const concept = workflowGraph(stepsReport(rented.store), workflowSpec()).nodes.find((n) => n.id === "concept");
    assert.equal(concept?.counts.blocked, 1);
    assert.equal(concept?.planned, true);
    assert.deepEqual(
      concept?.assets.map((a) => [a.asset, a.state, a.batch]),
      [["vase", "blocked", "p1"]],
    );
    assert.deepEqual(concept?.blocked, ["rentals off"]);
  });

  test("a store with no runs shows every stage and gate of the spec in order, all planned", () => {
    const empty = makeWorld();
    const drawn = workflowGraph(stepsReport(empty.store), workflowSpec());
    assert.deepEqual(
      drawn.nodes.map((n) => n.id),
      [
        "preview",
        "gate-1",
        "concept",
        "views",
        "cutout",
        "gate-2",
        "shape",
        "winner",
        "texture",
        "retopo",
        "bake",
        "rig",
        "game",
        "train",
        "evaluate",
        "turn-dataset",
        "turn-lora",
      ],
    );
    assert.ok(drawn.nodes.every((n) => n.planned && n.assets.length === 0));
    for (const edge of ["preview>gate-1", "gate-1>concept", "cutout>gate-2", "gate-2>shape", "game>train"])
      assert.ok(
        drawn.edges.some((e) => `${e.from}>${e.to}` === edge),
        edge,
      );
  });

  test("a rental wait counts on the first stage of the lane that holds batch A, whatever the spec names it", () => {
    const rented = makeWorld();
    const only = batch(
      rented,
      "p1",
      ["vase"],
      [stage("preview", { gate: "owner", params: { files: ["design.png"] } })],
    );
    assert.equal(addBatch(rented, only).code, 0);
    cli(rented, "run");
    approve(rented, "vase", "preview");
    const lanes = DEFAULT_WORKFLOW.lanes.map((lane) =>
      lane.id === "batch-a" ? { ...lane, stages: ["views", "concept"] } : lane,
    );
    const nodes = workflowGraph(stepsReport(rented.store), { ...DEFAULT_WORKFLOW, lanes }).nodes;
    assert.equal(nodes.find((n) => n.id === "views")?.counts.blocked, 1);
    assert.equal(nodes.find((n) => n.id === "concept")?.counts.blocked, 0);
  });

  test("a step's chip: a stage that waits on an earlier one is blocked, a stopped gate is blocked, a decided stage's owner gate waits for you", () => {
    const run = stepsReport(world.store).assets.find((a) => a.id === "kettle")?.runs[0];
    assert.ok(run);
    const step = (stage: string, kind: "stage" | "gate") =>
      run.steps.find((s) => s.stage === stage && s.kind === kind && (kind === "stage" || s.gate === "owner"));
    const gate = step("preview", "gate");
    const concept = step("concept", "stage");
    assert.ok(gate && concept);
    assert.equal(stepChip(run, gate), "waiting-for-you");
    assert.equal(stepChip(run, concept), "blocked");
    assert.equal(stepChip(run, { ...gate, state: "stopped" }), "blocked");
    assert.equal(stepChip(run, { ...gate, gate: "checks" }), "queued", "checks wait on no person");
    assert.equal(stepChip(run, { ...gate, gate: "qa" }), "queued", "QA waits on its review, not on you");
    assert.equal(stepChip({ ...run, state: "refused" }, concept), "failed");
    assert.equal(stepChip({ ...run, state: "stopped" }, gate), "blocked");
    assert.equal(stepChip({ ...run, state: "stopped" }, { ...concept, state: "done" }), "done");
  });

  test("an asset never ran when no step of any run started and no run was refused or stopped", () => {
    const run = stepsReport(world.store).assets.find((a) => a.id === "kettle")?.runs[0];
    assert.ok(run);
    const untouched = {
      ...run,
      state: "queued" as const,
      steps: run.steps.map(({ started_at: _started, ...s }) => ({ ...s, state: "queued" as const })),
    };
    const asset = (...runs: (typeof run)[]) => ({ id: "kettle", kind: "prop", runs });
    assert.equal(neverRan(asset(untouched)), true);
    assert.equal(neverRan(asset({ ...untouched, state: "refused" })), false, "a refused batch is a failure to show");
    assert.equal(neverRan(asset({ ...untouched, state: "stopped" })), false, "a stopped batch is a block to show");
    assert.equal(neverRan(asset(run, untouched)), false, "an asset that ran before");
  });

  test("a stopped batch's steps are blocked by the stop, and say so", () => {
    const report = stepsReport(world.store);
    const run = report.assets.find((a) => a.id === "kettle")?.runs[0];
    assert.ok(run);
    Object.assign(run, { state: "stopped" });
    const concept = workflowGraph(report, usedOnly).nodes.find((n) => n.id === "concept");
    assert.ok(concept?.blocked.includes("batch stopped"), concept?.blocked.join("; "));
    assert.equal(concept?.assets.find((a) => a.asset === "kettle")?.detail, "batch stopped");
  });

  test("a running node gives the share of its work done when the worker reports progress", () => {
    const report = stepsReport(world.store);
    const step = report.assets.find((a) => a.id === "kettle")?.runs[0]?.steps.find((s) => s.stage === "preview");
    assert.ok(step);
    Object.assign(step, { state: "running", progress: { step: 3, total: 4, series: {}, samples: [] } });
    const preview = workflowGraph(report, usedOnly).nodes.find((n) => n.id === "preview");
    assert.deepEqual([preview?.counts.running, preview?.percent], [1, 75]);
    assert.equal(node("preview")?.percent, undefined);
  });

  test("a running node and its path step say since when the machine gives no answer", () => {
    const report = stepsReport(world.store);
    const step = report.assets.find((a) => a.id === "kettle")?.runs[0]?.steps.find((s) => s.stage === "preview");
    assert.ok(step);
    const silent_since = "2026-01-02T10:36:00.000Z";
    Object.assign(step, { state: "running", progress: { silent_since, series: {}, samples: [] } });
    assert.equal(workflowGraph(report, usedOnly).nodes.find((n) => n.id === "preview")?.silent_since, silent_since);
    const steps = pathsOf(report).paths.flatMap((path) => path.steps);
    assert.equal(steps.find(({ name }) => name === "preview")?.silent_since, silent_since);
    assert.equal(node("preview")?.silent_since, undefined);
  });

  test("a stage no lane names runs on a rental when its batch places it there", () => {
    const report = stepsReport(world.store);
    const unlisted = { lanes: [], gates: [] };
    const at = () => workflowGraph(report, unlisted).nodes.find((n) => n.id === "preview");
    assert.deepEqual([at()?.kind, at()?.runs, at()?.lane], ["stage", "local", null]);
    const step = report.assets.find((a) => a.id === "kettle")?.runs[0]?.steps.find((s) => s.stage === "preview");
    assert.ok(step);
    Object.assign(step, { placement: "rented" });
    assert.deepEqual([at()?.kind, at()?.runs], ["rented batch", "rental"]);
  });
});
