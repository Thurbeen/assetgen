import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Batch } from "../../core/src/runner/schema.ts";
import { BAKE_STAGE_SCRIPT, BAKE_WORKER, bakeStage } from "../../core/src/workers/blender/index.ts";
import { addBatch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");
const CORE_TEST = join(import.meta.dirname, "..", "..", "core", "test");
const SOURCE_WORKER = join(CORE_TEST, "..", "test-blender", "fixture-source-worker.ts");
const FAKE_BLENDER = join(CORE_TEST, "stages", "fake-blender-bake.ts");

type Step = { stage: string; kind: string; state: string; error?: string };
type Steps = { assets: { id: string; runs: { steps: Step[] }[] }[] };
type Workflow = {
  lanes: { id: string; assets: string[] }[];
  assets: { asset: string; lane: string | null; stage: string | null }[];
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function bakeBatch(folder: string): Batch {
  const file = (name: string) => {
    writeFileSync(join(folder, name), name);
    return join(folder, name);
  };
  const worker = (argv: string[]) => ({
    transport: { kind: "subprocess" as const, argv },
    tool: { name: "fixture", version: "1.0.0" },
    image: null,
    variants: { default: { min_vram_mib: 0 } },
  });
  return {
    version: 2,
    name: "bake",
    project: "Fixture",
    round: "r1",
    workers: {
      source: worker([process.execPath, SOURCE_WORKER]),
      [BAKE_WORKER]: worker([process.execPath, BAKE_STAGE_SCRIPT, process.execPath, FAKE_BLENDER]),
    },
    stages: [
      stage("texture", { worker: "source", params: { files: { "textured.glb": file("textured.glb") } } }),
      stage("retopo", { worker: "source", params: { files: { "model.glb": file("model.glb") } } }),
      bakeStage({ high: "texture/textured.glb", low: "retopo/model.glb" }),
    ],
    assets: [{ id: "orb", kind: "prop", params: {} }],
  };
}

describe("the bake step on the dashboard", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const get = async <Report>(path: string): Promise<Report> => {
    const response = await fetch(`${base}/p/demo/api/${path}`);
    assert.equal(response.status, 200);
    return (await response.json()) as Report;
  };

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, bakeBatch(tempDir("dashboard-bake-inputs"))).code, 0);
    cli(world, "run");
    const config = join(tempDir("dashboard-bake"), "dashboard.json");
    mkdirSync(join(config, ".."), { recursive: true });
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], { stdio: "ignore" });
    for (let i = 0; ; i++) {
      try {
        await fetch(`${base}/api/projects`);
        break;
      } catch {
        if (i === 100) throw new Error("the dashboard never answered");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  after(() => server?.kill());

  test("a bake onto a mesh with no UV set shows as a failed bake step that names the missing UVs", async () => {
    const report = await get<Steps>("steps");
    const bake = report.assets
      .find((a) => a.id === "orb")
      ?.runs[0]?.steps.find((step) => step.kind === "stage" && step.stage === "bake");
    assert.equal(bake?.state, "failed");
    assert.match(bake?.error ?? "", /no UV set/);
  });

  test("the workflow places the bake in the CPU lane", async () => {
    const report = await get<Workflow>("workflow");
    assert.deepEqual(report.lanes.find((lane) => lane.id === "cpu")?.assets, ["orb"]);
    const orb = report.assets.find((position) => position.asset === "orb");
    assert.deepEqual([orb?.lane, orb?.stage], ["cpu", "bake"]);
  });
});
