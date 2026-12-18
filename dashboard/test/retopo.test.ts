import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, cli, makeWorld, tempDir, type World } from "../../core/test/runner/support.ts";
import { FAKE_QUADWILD, retopoBatch } from "../../core/test/stages/retopo-batch.ts";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");

type Step = {
  stage: string;
  kind: string;
  state: string;
  outputs: { name: string }[];
  checks: { name: string; passed: boolean }[];
  findings: unknown[];
  detail: string;
};
type Steps = { assets: { id: string; runs: { steps: Step[] }[] }[] };
type Workflow = {
  lanes: { id: string; built: boolean; assets: string[] }[];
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

describe("the retopo step on the dashboard", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const get = async <Report>(path: string): Promise<Report> => {
    const response = await fetch(`${base}/p/demo/api/${path}`);
    assert.equal(response.status, 200);
    return (await response.json()) as Report;
  };
  const retopoStep = (report: Steps, asset: string, kind = "stage") =>
    report.assets
      .find((a) => a.id === asset)
      ?.runs[0]?.steps.find((step) => step.kind === kind && step.stage === "retopo");

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, await retopoBatch("retopo", [process.execPath, FAKE_QUADWILD])).code, 0);
    cli(world, "run");
    const config = join(tempDir("dashboard-retopo"), "dashboard.json");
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

  test("each asset's run shows its retopo step, with the quad mesh or the finding of an open mesh", async () => {
    const report = await get<Steps>("steps");
    const done = retopoStep(report, "orb");
    assert.equal(done?.state, "done");
    assert.deepEqual(done?.outputs.map((file) => file.name).sort(), ["model.glb", "quads.obj"]);
    assert.equal(retopoStep(report, "orb", "gate")?.state, "done");
    const open = retopoStep(report, "leaky-orb", "gate");
    assert.equal(open?.state, "failed");
    assert.match(open?.detail ?? "", /a check did not pass: .*boundary edges/);
    assert.equal(open?.findings.length, 1);
    assert.deepEqual(
      open?.checks.map((check) => [check.name, check.passed]),
      [["maxOpenInputEdges", false]],
    );
  });

  test("the workflow places retopo in the CPU lane", async () => {
    const report = await get<Workflow>("workflow");
    const cpu = report.lanes.find((lane) => lane.id === "cpu");
    assert.equal(cpu?.built, true);
    assert.deepEqual(cpu?.assets, ["leaky-orb"]);
    const leaky = report.assets.find((position) => position.asset === "leaky-orb");
    assert.deepEqual([leaky?.lane, leaky?.stage], ["cpu", "retopo"]);
  });
});
