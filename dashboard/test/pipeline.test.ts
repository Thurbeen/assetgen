import assert from "node:assert/strict";
import { type ChildProcess, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { startDashboard } from "./dashboard-server.ts";

type Stage = { id: string; label: string; kind: string; steps: string[]; board?: boolean };
type PipelineState = {
  source: string;
  version: number;
  editable: boolean;
  versions: { n: number; at: string }[];
  pipeline: { stages: Stage[] };
  problems: { level: string; stage?: string; text: string }[];
  templates: { id: string; pipeline: { stages: Stage[] } }[];
  steps: string[];
};
type Board = {
  version: number;
  columns: { id: string; counts: Record<string, number> }[];
  assets: { asset: string; stage: string | null; state: string; strip: (string | null)[]; url: string }[];
  counts: Record<string, number>;
};

const LAUNCH = join(import.meta.dirname, "..", "src", "launch.mjs");

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("the pipeline and the board", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let config: string;
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200);
    return (await response.json()) as T;
  };
  const save = (project: string, body: unknown, origin = base) =>
    fetch(`${base}/p/${project}/api/pipeline`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    });

  before(async () => {
    world = makeWorld();
    const spec = batch(
      world,
      "b1",
      ["kettle", "lamp"],
      [
        stage("preview", { gate: "owner", params: { files: ["design.png"] } }),
        stage("concept", { needs: ["preview"], params: { files: ["seed-1.png"] } }),
      ],
    );
    assert.equal(addBatch(world, spec).code, 0);
    cli(world, "run");
    const folder = tempDir("dashboard-pipeline");
    config = join(folder, "dashboard.json");
    const live = tempDir("not-a-runner-store");
    writeJson(config, {
      projects: [
        { id: "demo", store: world.store },
        { id: "live", store: live },
      ],
    });
    ({ server, base } = await startDashboard(["--config", config]));
  });

  after(() => server?.kill());

  test("a project with nothing saved shows the default stages, with the templates and every known step", async () => {
    const state = await get<PipelineState>("/p/demo/api/pipeline");
    assert.equal(state.source, "default");
    assert.equal(state.version, 0);
    assert.equal(state.editable, true);
    assert.equal(state.pipeline.stages.length, 7);
    assert.deepEqual(state.problems, []);
    assert.deepEqual(
      state.templates.map((t) => t.id),
      ["rigged", "static", "from-concept", "images"],
    );
    assert.ok(state.steps.includes("preview") && state.steps.includes("retopo"));
  });

  test("the board counts each asset once per column, on the default stages", async () => {
    const board = await get<Board>("/p/demo/api/board");
    assert.equal(board.columns.length, 7);
    assert.equal(board.columns.find((c) => c.id === "gate-1")?.counts["waiting-for-you"], 2);
    assert.equal(board.counts["waiting-for-you"], 2);
    assert.deepEqual(board.assets.find((a) => a.asset === "kettle")?.url, "/p/demo/activity?run=kettle%7Cb1");
  });

  test("a saved pipeline is the next version, and the board follows it", async () => {
    const stages: Stage[] = [
      { id: "draw", label: "Draw", kind: "run", steps: ["preview", "concept"] },
      { id: "pick", label: "Pick", kind: "gate", steps: ["preview"] },
    ];
    const response = await save("demo", { pipeline: { stages }, base: 0 });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { version: 1, problems: [] });
    const state = await get<PipelineState>("/p/demo/api/pipeline");
    assert.deepEqual(
      { source: state.source, version: state.version, versions: state.versions.map((v) => v.n) },
      { source: "store", version: 1, versions: [1] },
    );
    const board = await get<Board>("/p/demo/api/board");
    assert.deepEqual(
      board.columns.map((c) => c.id),
      ["draw", "pick"],
    );
    assert.deepEqual(board.assets.find((a) => a.asset === "lamp")?.strip, ["done", "waiting-for-you"]);
  });

  test("a pipeline with an error, a cross-site request and a store the runner does not own are refused", async () => {
    const bad = await save("demo", {
      pipeline: { stages: [{ id: "a", label: "A", kind: "gate", steps: ["x"] }] },
      base: 1,
    });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /no stage before it runs/);
    assert.equal((await save("demo", { pipeline: { stages: [] } }, "http://elsewhere.test")).status, 403);
    assert.equal((await save("demo", {})).status, 400);
    const live = await save("live", {
      pipeline: { stages: [{ id: "a", label: "A", kind: "run", steps: ["x"] }] },
      base: 0,
    });
    assert.equal(live.status, 409);
    assert.equal((await get<PipelineState>("/p/live/api/pipeline")).editable, false);
    assert.equal((await get<PipelineState>("/p/demo/api/pipeline")).version, 1);
  });

  test("a save built on an older version is refused with the newest one, so two editors never overwrite each other", async () => {
    const stages: Stage[] = [{ id: "draw", label: "Draw", kind: "run", steps: ["preview"] }];
    const newest = (await get<PipelineState>("/p/demo/api/pipeline")).version;
    assert.equal((await save("demo", { pipeline: { stages }, base: newest })).status, 200);
    const stale = await save("demo", { pipeline: { stages }, base: newest });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), {
      error: `the pipeline changed elsewhere: version ${newest + 1} is the newest, this draft was built on version ${newest}`,
      current: newest + 1,
    });
    assert.equal((await save("demo", { pipeline: { stages } })).status, 400);
    assert.equal((await get<PipelineState>("/p/demo/api/pipeline")).version, newest + 1);
  });

  test("pipeline save --base on the command line is refused the same way, and saves on the newest", async () => {
    const newest = (await get<PipelineState>("/p/demo/api/pipeline")).version;
    const file = join(tempDir("pipeline-file"), "pipeline.json");
    writeJson(file, { stages: [{ id: "draw", label: "Draw", kind: "run", steps: ["concept"] }] });
    const saveFile = (base: number) =>
      spawnSync(
        process.execPath,
        [LAUNCH, "pipeline", "save", file, "--base", String(base), "--project", "demo", "--config", config, "--json"],
        {
          encoding: "utf8",
        },
      );
    const stale = saveFile(newest - 1);
    assert.equal(stale.status, 1, stale.stdout);
    assert.match(stale.stderr, new RegExp(`version ${newest} is the newest`));
    const saved = saveFile(newest);
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(JSON.parse(saved.stdout).version, newest + 1);
  });
});
