import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  fakeWorker,
  makeWorld,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { pipelineOf, savePipeline } from "../../core/src/pipeline.ts";
import { recordReview } from "../../core/src/runner/reviews.ts";
import { startDashboard } from "./dashboard-server.ts";

type Waiting = { asset: string; stage: string; candidates: number; url: string };
type Workflow = {
  lanes: {
    id: string;
    label: string;
    built: boolean;
    rentals: { name: string; state: string }[];
    adapters: {
      loop: string;
      kept: { round: number } | null;
      rounds: { round: number; state: string; url: string }[];
    }[];
  }[];
  gates: { id: string; label: string; waiting: Waiting[] }[];
  rentals: { warning: boolean };
};

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type GraphNode = {
  id: string;
  label: string;
  kind: string;
  runs: string;
  planned: boolean;
  counts: Record<string, number>;
  blocked: string[];
  agents: { name: string; role: string }[];
  links: { review: string; runs: string; gate?: string };
  assets: { asset: string; state: string; detail: string; url: string }[];
};
type Graph = { nodes: GraphNode[]; edges: { from: string; to: string }[] };

const fakeFleet = (dir: string) => {
  const tasks = join(dir, "tasks.json");
  const task = (name: string, project: string, step: string) => ({
    metadata: {
      name,
      labels: { "thurcast.dev/project": project, "thurcast.dev/role": "generation", "example/step": step },
    },
    status: { phase: "Running", agentState: "working", sessionState: "Running" },
  });
  writeJson(tasks, [
    task("drawer", "demo", "concept"),
    task("other-project", "elsewhere", "concept"),
    task("no-step", "demo", ""),
  ]);
  const fleet = join(dir, "fleet");
  writeFileSync(fleet, `#!/bin/sh\ncase "$1 $2" in 'list task') cat '${tasks}';; *) echo '[]';; esac\n`);
  chmodSync(fleet, 0o755);
  return fleet;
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

describe("the workflow view", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let folder: string;
  const workflow = async (): Promise<Workflow> => {
    const response = await fetch(`${base}/p/demo/api/workflow`);
    assert.equal(response.status, 200);
    return (await response.json()) as Workflow;
  };

  before(async () => {
    world = makeWorld();
    const spec = batch(
      world,
      "b1",
      ["kettle", "lamp"],
      [
        stage("preview", { gate: "owner", params: { files: ["design.png"] } }),
        stage("concept", { needs: ["preview"], params: { files: ["seed-1.png", "seed-2.png"] } }),
        stage("cutout", { needs: ["concept"], gate: "owner", params: { files: ["seed-1.png", "seed-2.png"] } }),
        stage("shape", { needs: ["cutout"], params: { files: ["model.glb"] } }),
      ],
    );
    assert.equal(addBatch(world, spec).code, 0);
    const outside = batch(
      world,
      "b2",
      [{ id: "jar", kind: "prop", params: { polish: { fail: "broken" } } }],
      [stage("polish")],
    );
    assert.equal(addBatch(world, outside).code, 0);
    cli(world, "run");
    const template = join(tempDir("adapter-template"), "turn.json");
    writeJson(template, {
      version: 2,
      name: "adapters-turn",
      project: "Fixture",
      workers: { fake: fakeWorker(world) },
      stages: [
        stage("train", {
          params: {
            files: ["adapter.safetensors"],
            metrics: {
              verdict: "keep: near-copy views 3 -> 1",
              evaluation: { near_copy_views: { baseline: 3, candidate: 1 } },
            },
          },
        }),
      ],
    });
    assert.equal(cli(world, "adapters", "init", "turn", template, "--every", "1").code, 0);
    recordReview(world.store, {
      asset: "lamp",
      round: "r1",
      stage: "preview",
      decision: "approved",
      comment: "",
      by: "owner",
    });
    cli(world, "run");
    const picked = batch(
      world,
      "b3",
      ["mug"],
      [stage("preview", { gate: "owner", params: { files: ["design.png"] } })],
    );
    assert.equal(addBatch(world, picked).code, 0);
    cli(world, "run");
    recordReview(world.store, {
      asset: "mug",
      round: "r1",
      stage: "preview",
      decision: "approved",
      comment: "",
      by: "owner",
    });
    writeJson(join(world.store, "_pipeline", "settings.json"), { rentals: { enabled: true, ceiling: 50 } });
    rental(world, "a", { stages: ["concept"], deleted_at: new Date(Date.now() - 3_000_000).toISOString() });
    rental(world, "b", { stages: ["shape"], deleted_at: null });

    folder = tempDir("dashboard-workflow");
    const config = join(folder, "dashboard.json");
    const bare = makeWorld();
    writeJson(config, {
      projects: [
        { id: "bare", store: bare.store },
        {
          id: "demo",
          store: world.store,
          fleet: { command: [fakeFleet(folder)], labels: { step: "example/step" } },
        },
      ],
    });
    ({ server, base } = await startDashboard(["--config", config]));
  });

  after(() => server?.kill());

  test("the API lists who waits at each gate, with a link to the run to review", async () => {
    const report = await workflow();
    const waiting = (id: string) => report.gates.find((gate) => gate.id === id)?.waiting ?? [];
    assert.deepEqual(
      waiting("gate-1").map((w) => [w.asset, w.url]),
      [["kettle", "/p/demo/activity?run=kettle%7Cb1"]],
    );
    assert.deepEqual(
      waiting("gate-2").map((w) => [w.asset, w.candidates]),
      [["lamp", 2]],
    );
    assert.equal(report.rentals.warning, true);
    const adapters = report.lanes.find((lane) => lane.id === "adapters")?.adapters ?? [];
    assert.deepEqual(
      adapters.map((loop) => [loop.loop, loop.kept?.round, loop.rounds.map((r) => [r.round, r.state, r.url])]),
      [
        [
          "turn",
          1,
          [
            [1, "keep", "/p/demo/activity?run=turn-1%7Cadapters-turn-1"],
            [2, "training", "/p/demo/activity?run=turn-2%7Cadapters-turn-2"],
          ],
        ],
      ],
    );
    const summary = (await (await fetch(`${base}/p/demo/api/summary`)).json()) as {
      counts: { states: Record<string, number> };
    };
    assert.equal(summary.counts.states["waiting-for-you"], 2, "the nav count is what the gate cards list");
  });

  const graph = async (): Promise<Graph> => {
    const response = await fetch(`${base}/p/demo/api/workflow/graph`);
    assert.equal(response.status, 200);
    return (await response.json()) as Graph;
  };

  test("each step of the steps API carries its state chip, by the graph's rule", async () => {
    const response = await fetch(`${base}/p/demo/api/steps`);
    const report = (await response.json()) as {
      assets: { id: string; runs: { batch: string; steps: { stage: string; kind: string; chip: string }[] }[] }[];
    };
    const steps = report.assets.find((a) => a.id === "kettle")?.runs.find((r) => r.batch === "b1")?.steps ?? [];
    const chip = (stage: string, kind: string) => steps.find((s) => s.stage === stage && s.kind === kind)?.chip;
    assert.equal(chip("preview", "gate"), "waiting-for-you");
    assert.equal(chip("concept", "stage"), "blocked");
  });

  test("the graph API has the nodes and edges of the project, with counts, agents and links", async () => {
    const { nodes, edges } = await graph();
    assert.deepEqual(
      nodes.filter((node) => !node.planned).map((node) => [node.id, node.kind, node.runs]),
      [
        ["preview", "stage", "local"],
        ["train", "stage", "local"],
        ["polish", "stage", "local"],
        ["gate-1", "user gate", "local"],
        ["concept", "rented batch", "rental"],
        ["cutout", "stage", "local"],
        ["gate-2", "user gate", "local"],
        ["shape", "rented batch", "rental"],
      ],
    );
    assert.ok(edges.some((edge) => edge.from === "gate-1" && edge.to === "concept"));
    const planned = nodes.filter((node) => node.planned).map((node) => node.id);
    assert.ok(planned.includes("views") && planned.includes("bake"), planned.join());
    assert.deepEqual(
      nodes
        .find((node) => node.id === "concept")
        ?.assets.filter((a) => a.state === "blocked" && a.detail.includes("rental"))
        .map((a) => a.asset),
      ["mug"],
    );
    const at = (id: string) => nodes.find((node) => node.id === id) as GraphNode;
    assert.equal(at("gate-1").counts["waiting-for-you"], 1);
    assert.equal(at("gate-2").counts["waiting-for-you"], 1);
    assert.equal(at("polish").counts.failed, 1);
    assert.deepEqual(
      at("concept").agents.map((agent) => [agent.name, agent.role]),
      [["drawer", "generation"]],
    );
    assert.deepEqual(at("preview").agents, []);
    assert.equal(at("gate-1").links.gate, "/p/demo/review?asset=kettle&batch=b1");
    assert.equal(at("gate-1").links.review, "/p/demo/assets?filter=all&assets=kettle");
    assert.equal(at("preview").links.runs, "/p/demo/activity");
    assert.deepEqual(
      at("gate-1")
        .assets.filter((asset) => asset.state === "waiting-for-you")
        .map((asset) => [asset.asset, asset.url]),
      [["kettle", "/p/demo/activity?run=kettle%7Cb1"]],
    );
  });

  test("a gate an agent decides opens its run from the graph, not Review", async () => {
    const { pipeline } = pipelineOf(world.store);
    const byAgent = pipeline.stages.map((s) => (s.id === "gate-1" ? { ...s, decides: "agent" as const } : s));
    savePipeline(world.store, { ...pipeline, stages: byAgent });
    try {
      const gate = (await graph()).nodes.find((node) => node.id === "gate-1") as GraphNode;
      assert.equal(gate.links.gate, "/p/demo/activity?run=kettle%7Cb1");
    } finally {
      savePipeline(world.store, pipeline);
    }
    const gate = (await graph()).nodes.find((node) => node.id === "gate-1") as GraphNode;
    assert.equal(gate.links.gate, "/p/demo/review?asset=kettle&batch=b1");
  });
});
