import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import {
  boardOf,
  checkPipeline,
  DEFAULT_PIPELINE,
  type BoardRow,
  type Pipeline,
  PipelineChangedElsewhere,
  PipelineRefused,
  pipelineFromWorkflow,
  STEP_KINDS,
  pipelineOf,
  readPipelineVersions,
  savePipeline,
  workflowSpecOf,
} from "../src/pipeline.ts";
import { type StepsReport, stepsReport } from "../src/steps.ts";
import { assetStates } from "../src/workflow-graph.ts";
import { DEFAULT_WORKFLOW } from "../src/workflow.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";

const withStages = (stages: Pipeline["stages"]): Pipeline => ({ stages });
const chipsOf = ({ strip }: BoardRow) => strip.map(({ step, state }) => `${step} ${state}`);
const ids = (pipeline: Pipeline) => pipeline.stages.map((stage) => stage.id);
const problemsOf = (pipeline: Pipeline) =>
  checkPipeline(pipeline).map(({ stage, level, text }) => ({ stage, level, text }));

describe("the default pipeline", () => {
  test("has the seven stages of the default template, two of them gates, and no problem", () => {
    assert.deepEqual(ids(DEFAULT_PIPELINE), ["previews", "gate-1", "batch-a", "cutout", "gate-2", "batch-b", "finish"]);
    assert.deepEqual(
      DEFAULT_PIPELINE.stages.filter((stage) => stage.kind === "gate").map((stage) => stage.id),
      ["gate-1", "gate-2"],
    );
    assert.deepEqual(checkPipeline(DEFAULT_PIPELINE), []);
  });

  test("gives the workflow report the default lanes, without the training loop, and the default gates", () => {
    const spec = workflowSpecOf(DEFAULT_PIPELINE);
    assert.deepEqual(
      spec.lanes.map((lane) => [lane.id, lane.place, lane.stages]),
      DEFAULT_WORKFLOW.lanes
        .filter((lane) => lane.id !== "adapters")
        .map((lane) => [
          lane.id === "previews" ? "previews" : lane.id === "cpu" ? "finish" : lane.id,
          lane.place,
          lane.stages,
        ]),
    );
    assert.deepEqual(
      spec.gates.map((gate) => [gate.id, gate.stages]),
      DEFAULT_WORKFLOW.gates.map((gate) => [gate.id, gate.stages]),
    );
  });
});

test("a project's workflow lanes and gates become a pipeline, each gate after the last lane it guards", () => {
  const pipeline = pipelineFromWorkflow({
    lanes: [
      { id: "draw", label: "Drawing", place: "home", stages: ["preview", "concept"] },
      { id: "clean", label: "Cleaning", place: "cpu", stages: ["cutout"] },
    ],
    gates: [
      { id: "look", label: "Look at it", stages: ["concept", "cutout"] },
      { id: "pick", label: "Pick one", stages: ["preview"] },
    ],
  });
  assert.deepEqual(pipeline && ids(pipeline), ["draw", "pick", "clean", "look"]);
  assert.equal(pipeline?.stages[2]?.place, "local-cpu");
  assert.equal(pipelineFromWorkflow({}), undefined);
});

describe("per-stage configuration", () => {
  test("every default stage names its step kind, and each gate says what a person reviews", () => {
    assert.deepEqual(
      DEFAULT_PIPELINE.stages.map((stage) => [stage.id, stage.step_kind]),
      [
        ["previews", "image-generator"],
        ["gate-1", "review"],
        ["batch-a", "image-generator"],
        ["cutout", "cutout"],
        ["gate-2", "review"],
        ["batch-b", "3d-generator"],
        ["finish", "rig"],
      ],
    );
    for (const stage of DEFAULT_PIPELINE.stages.filter((s) => s.kind === "gate")) {
      assert.equal(stage.decides, "owner");
      assert.ok(stage.reviews);
    }
    assert.deepEqual(STEP_KINDS, [
      "image-generator",
      "3d-generator",
      "texture-generator",
      "cutout",
      "retopology",
      "bake",
      "rig",
      "review",
    ]);
  });

  test("refuses a gate that is not a review, a GPU name off a local GPU, and a storage root that is not editable", () => {
    const stages: Pipeline["stages"] = [
      {
        id: "draw",
        label: "Draw",
        kind: "run",
        steps: ["sketch"],
        step_kind: "image-generator",
        place: "rented-gpu",
        gpu: "desk-gpu",
      },
      { id: "look", label: "Look", kind: "gate", steps: ["sketch"], step_kind: "bake" },
    ];
    assert.deepEqual(problemsOf(withStages(stages)), [
      { stage: "draw", level: "error", text: "a GPU name needs the local GPU: desk-gpu is not rented" },
      { stage: "look", level: "error", text: "a gate is a review: its step kind is review" },
    ]);
    assert.throws(
      () => savePipeline(makeWorld().store, { stages: [{ ...stages[0], storage: "attic" }] } as unknown as Pipeline),
      /storage must be equal to one of the allowed values/,
    );
  });

  test("warns when a gate is given a storage root, or a run stage says what it reviews", () => {
    const stages: Pipeline["stages"] = [
      { id: "draw", label: "Draw", kind: "run", steps: ["sketch"], reviews: "the sketch" },
      { id: "look", label: "Look", kind: "gate", steps: ["sketch"], storage: "bulk" },
    ];
    assert.deepEqual(problemsOf(withStages(stages)), [
      { stage: "draw", level: "warning", text: "only a gate reviews: what it reviews is ignored" },
      { stage: "look", level: "warning", text: "a gate runs nothing: its machine, worker and tries are ignored" },
    ]);
  });

  test("a stage's step kind, compute, human gate and storage root are saved and read back", () => {
    const world = makeWorld();
    const mine = withStages([
      {
        id: "draw",
        label: "Draw",
        kind: "run",
        steps: ["sketch"],
        step_kind: "image-generator",
        place: "local-gpu",
        gpu: "desk-gpu",
        storage: "bulk",
      },
      {
        id: "look",
        label: "Look",
        kind: "gate",
        steps: ["sketch"],
        step_kind: "review",
        decides: "agent",
        reviews: "the sketch",
      },
      {
        id: "model",
        label: "Model",
        kind: "run",
        steps: ["mesh"],
        step_kind: "3d-generator",
        place: "local-cpu",
        storage: "store",
      },
    ]);
    savePipeline(world.store, mine);
    assert.deepEqual(pipelineOf(world.store).pipeline, mine);
  });
});

describe("checking a pipeline", () => {
  const run = (id: string, steps: string[], more: object = {}) => ({
    id,
    label: id,
    kind: "run" as const,
    steps,
    ...more,
  });
  const gate = (id: string, steps: string[], more: object = {}) => ({
    id,
    label: id,
    kind: "gate" as const,
    steps,
    ...more,
  });

  test("refuses a pipeline the board could not draw", () => {
    assert.deepEqual(problemsOf(withStages([])), [
      { stage: undefined, level: "error", text: "the pipeline has no stage" },
    ]);
    assert.deepEqual(problemsOf(withStages([run("a", ["x"]), run("a", ["y"])])), [
      { stage: "a", level: "error", text: "the id a is used twice" },
    ]);
    assert.deepEqual(problemsOf(withStages([run("a", ["x"]), run("b", ["x"])])), [
      { stage: "b", level: "error", text: "the step x is already run by a" },
    ]);
    assert.deepEqual(problemsOf(withStages([gate("g", ["x"]), run("a", ["x"])])), [
      { stage: "g", level: "error", text: "it guards x, which no stage before it runs" },
    ]);
    assert.deepEqual(problemsOf(withStages([run("a", [])])), [
      { stage: "a", level: "error", text: "a stage runs no step" },
    ]);
    assert.deepEqual(problemsOf(withStages([run("a", ["x"], { tries: 2, keep: 3 })])), [
      { stage: "a", level: "error", text: "it keeps more tries than it makes" },
    ]);
    assert.deepEqual(problemsOf(withStages([run("a", ["x"], { on_pass: "nowhere" })])), [
      { stage: "a", level: "error", text: "after it passes it goes to nowhere, which is not a stage" },
    ]);
  });

  test("warns, without refusing, when a stage needs what no earlier stage makes or a gate is given run settings", () => {
    assert.deepEqual(problemsOf(withStages([run("a", ["x"], { input: "views" })])), [
      { stage: "a", level: "warning", text: "it needs views, which no earlier stage makes" },
    ]);
    assert.deepEqual(problemsOf(withStages([run("a", ["x"]), gate("g", ["x"], { tries: 2 })])), [
      { stage: "g", level: "warning", text: "a gate runs nothing: its machine, worker and tries are ignored" },
    ]);
  });
});

describe("saving a pipeline", () => {
  test("keeps every version, newest in use, and refuses one with errors", () => {
    const world = makeWorld();
    assert.deepEqual(pipelineOf(world.store), { pipeline: DEFAULT_PIPELINE, source: "default", version: 0 });
    const mine = withStages([{ id: "draw", label: "Draw", kind: "run", steps: ["preview"] }]);
    assert.deepEqual(savePipeline(world.store, mine, { at: new Date("2026-12-20T10:00:00Z") }), { version: 1 });
    assert.deepEqual(savePipeline(world.store, DEFAULT_PIPELINE), { version: 2 });
    assert.deepEqual(
      readPipelineVersions(world.store).versions.map((v) => [v.n, ids(v.pipeline)]),
      [
        [1, ["draw"]],
        [2, ids(DEFAULT_PIPELINE)],
      ],
    );
    assert.equal(pipelineOf(world.store).version, 2);
    const before = readFileSync(join(world.store, "_pipeline", "pipeline.json"), "utf8");
    assert.throws(() => savePipeline(world.store, withStages([])), PipelineRefused);
    assert.throws(() => savePipeline(world.store, { stages: [{ id: "Bad id" }] }));
    assert.equal(readFileSync(join(world.store, "_pipeline", "pipeline.json"), "utf8"), before);
  });

  test("a save with a base that is not the newest version is refused with the newest", () => {
    const world = makeWorld();
    const mine = withStages([{ id: "draw", label: "Draw", kind: "run", steps: ["preview"] }]);
    assert.deepEqual(savePipeline(world.store, mine, { base: 0 }), { version: 1 });
    assert.throws(
      () => savePipeline(world.store, mine, { base: 0 }),
      (error) => error instanceof PipelineChangedElsewhere && error.current === 1,
    );
    assert.deepEqual(savePipeline(world.store, mine, { base: 1 }), { version: 2 });
  });

  test("the pipeline command answers with one line that says what replaced it", () => {
    const world = makeWorld();
    for (const words of [["pipeline"], ["pipeline", "save", "FILE", "--base", "1"], ["--json", "pipeline", "check"]]) {
      const gone = cli(world, ...words);
      assert.equal(gone.code, 2);
      assert.match(
        gone.stderr,
        /^thurcast: the saved pipeline is gone: .*thurcast asset steps.*thurcast board show\n$/,
      );
    }
  });

  test("the project config's pipeline, then its workflow, stand in until one is saved", () => {
    const world = makeWorld();
    const mine = withStages([{ id: "draw", label: "Draw", kind: "run", steps: ["preview"] }]);
    assert.equal(pipelineOf(world.store, { pipeline: mine }).source, "project");
    assert.equal(
      pipelineOf(world.store, { workflow: { lanes: [{ id: "d", label: "D", place: "home", stages: ["x"] }] } }).source,
      "workflow",
    );
    assert.equal(existsSync(join(world.store, "_pipeline", "pipeline.json")), false);
  });
});

describe("the board", () => {
  let world: World;
  const approve = (asset: string, name: string) => {
    const outputs = readManifestJson(world, asset).rounds.r1?.stages[name]?.outputs ?? {};
    review(world, [{ asset, stage: name, decision: "approved", outputs }]);
  };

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
    for (const asset of ["lamp", "stool", "crate"]) approve(asset, "preview");
    cli(world, "run");
    approve("stool", "cutout");
    cli(world, "run");
  });

  test("counts each asset once, in the column it sits in, with a strip of its own steps", () => {
    const board = boardOf(stepsReport(world.store), DEFAULT_PIPELINE);
    const row = (asset: string) => {
      const found = board.assets.find((a) => a.asset === asset);
      return found && { stage: found.stage, state: found.state, strip: chipsOf(found), next: found.next };
    };
    assert.deepEqual(row("kettle"), {
      stage: "gate-1",
      state: "waiting-for-you",
      strip: ["preview waiting-for-you", "concept blocked", "cutout blocked", "shape blocked", "retopo blocked"],
      next: "bake",
    });
    assert.deepEqual([row("lamp")?.stage, row("lamp")?.state], ["cutout", "blocked"]);
    assert.deepEqual(row("crate"), {
      stage: "batch-a",
      state: "failed",
      strip: ["preview done", "concept failed", "cutout blocked", "shape blocked", "retopo blocked"],
      next: "bake",
    });
    assert.deepEqual(row("stool")?.strip, ["preview done", "concept done", "cutout done", "shape done", "retopo done"]);
    const column = (id: string) => board.columns.find((c) => c.id === id)?.counts;
    assert.equal(column("gate-1")?.["waiting-for-you"], 1);
    assert.deepEqual([column("gate-2")?.["waiting-for-you"], column("cutout")?.blocked], [0, 1]);
    assert.equal(column("batch-a")?.failed, 1);
    assert.deepEqual(
      { waiting: board.counts["waiting-for-you"], failed: board.counts.failed, done: board.counts.done },
      { waiting: 1, failed: 1, done: 1 },
    );
  });

  test("counts the same states as the top bar, which reads each asset's chip", () => {
    const report = stepsReport(world.store);
    assert.deepEqual(boardOf(report, DEFAULT_PIPELINE).counts, assetStates(report.assets));
  });

  test("an asset in a hidden stage sits in the nearest shown column before it", () => {
    const hidden: Pipeline = {
      ...DEFAULT_PIPELINE,
      stages: DEFAULT_PIPELINE.stages.map((s) => (s.id === "batch-a" ? { ...s, board: false } : s)),
    };
    const board = boardOf(stepsReport(world.store), hidden);
    const crate = board.assets.find((a) => a.asset === "crate");
    assert.equal(crate?.stage, "gate-1");
    assert.equal(board.columns.find((c) => c.id === "gate-1")?.counts.failed, 1);
  });

  test("an asset in a hidden first stage sits in the first shown column", () => {
    const hidden: Pipeline = {
      ...DEFAULT_PIPELINE,
      stages: DEFAULT_PIPELINE.stages.map((s) =>
        ["previews", "gate-1", "batch-a"].includes(s.id) ? { ...s, board: false } : s,
      ),
    };
    const board = boardOf(stepsReport(world.store), hidden);
    assert.equal(board.assets.find((a) => a.asset === "crate")?.stage, "cutout");
    const placed = board.columns.reduce((sum, column) => sum + column.counts.failed, 0);
    assert.equal(placed, board.counts.failed);
  });

  test("follows a configured pipeline: its own columns, order and hidden stages", () => {
    const mine: Pipeline = withStages([
      { id: "everything", label: "Everything", kind: "run", steps: ["preview", "concept", "cutout"] },
      { id: "pick", label: "Pick", kind: "gate", steps: ["preview"] },
      { id: "look", label: "Look", kind: "gate", steps: ["concept", "cutout"], board: false },
      { id: "model", label: "Model", kind: "run", steps: ["shape", "retopo"] },
    ]);
    const board = boardOf(stepsReport(world.store), mine);
    assert.deepEqual(
      board.columns.map((c) => c.id),
      ["everything", "pick", "model"],
    );
    assert.equal(board.assets.find((a) => a.asset === "kettle")?.stage, "pick");
    assert.equal(board.assets.find((a) => a.asset === "crate")?.stage, "everything");
    assert.equal(board.assets.find((a) => a.asset === "lamp")?.stage, "everything", "its gate has no column");
  });

  describe("the strip of an asset", () => {
    const rowOf = (add: (world: World) => void) => {
      const own = makeWorld();
      add(own);
      cli(own, "run");
      const found = boardOf(stepsReport(own.store), DEFAULT_PIPELINE).assets.find((a) => a.asset === "rug");
      assert.ok(found);
      return { strip: chipsOf(found), next: found.next };
    };
    const queue = (own: World, name: string, stages: ReturnType<typeof stage>[], more = {}) =>
      assert.equal(addBatch(own, batch(own, name, ["rug"], stages, more)).code, 0);

    test("holds a step the pipeline does not name, with no next step", () => {
      const row = rowOf((own) => queue(own, "weave-1", [stage("weave")]));
      assert.deepEqual([row.strip, row.next], [["weave done"], undefined]);
    });

    test("adds the steps of a later batch after the ones before it, and names the next one in the recipe", () => {
      const row = rowOf((own) => {
        queue(own, "one", [stage("concept"), stage("weave", { needs: ["concept"] })]);
        queue(own, "two", [stage("shape")], { round: "r2" });
      });
      assert.deepEqual(row.strip, ["concept done", "weave done", "shape done"]);
      assert.equal(row.next, "winner");
    });

    test("names no next step after the last one of the recipe", () => {
      assert.equal(rowOf((own) => queue(own, "game-1", [stage("game")])).next, undefined);
    });

    test("is empty for an asset whose only batch is refused", () => {
      const refused = {
        store: "",
        runner: false,
        live: true,
        assets: [
          { id: "rug", kind: "prop", runs: [{ batch: "b", state: "refused", round: "r1", batch_cost: 0, steps: [] }] },
        ],
        rentals: { ...stepsReport(world.store).rentals },
      } satisfies StepsReport;
      const [row] = boardOf(refused, DEFAULT_PIPELINE).assets;
      assert.deepEqual([row?.state, row?.strip, row?.next], ["failed", [], undefined]);
    });

    test("says why a step is blocked or failed", () => {
      const { assets } = boardOf(stepsReport(world.store), DEFAULT_PIPELINE);
      const reasonOf = (asset: string) => assets.find((a) => a.asset === asset)?.strip[1]?.reason ?? "";
      assert.match(reasonOf("kettle"), /preview/);
      assert.match(reasonOf("crate"), /out of memory/);
    });
  });
});
