import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");

type StepFile = { name: string; path: string; sha256: string; media: string; url: string };
type Step = {
  id: string;
  stage: string;
  kind: "stage" | "gate";
  label: string;
  state: "queued" | "running" | "done" | "failed";
  detail: string;
  round?: string;
  started_at?: string;
  ended_at?: string;
  inputs: StepFile[];
  outputs: StepFile[];
  checks: unknown[];
  findings: unknown[];
  decisions: { decision: string; by: string; comment: string }[];
  error?: string;
  log?: string;
};
type Report = {
  runner: boolean;
  reason?: string;
  assets: { id: string; runs: { batch: string; state: string; steps: Step[] }[] }[];
  rentals: {
    ceiling: number | null;
    spent: number;
    instances: {
      name: string;
      gpu_type: string;
      state: string;
      cost: number;
      forgotten: boolean;
    }[];
  };
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("every step of every run, through the dashboard", () => {
  let world: World;
  let legacy: string;
  let base: string;
  let server: ChildProcess;

  const steps = async (project = "demo"): Promise<Report> => {
    const response = await fetch(`${base}/p/${project}/api/steps`);
    assert.equal(response.status, 200);
    return (await response.json()) as Report;
  };
  const stepsOf = (report: Report, asset: string) => report.assets.find((a) => a.id === asset)?.runs[0]?.steps ?? [];
  const step = (report: Report, asset: string, id: string) => {
    const found = stepsOf(report, asset).find((s) => s.id === id);
    assert.ok(found, `${asset} has a step ${id}: ${stepsOf(report, asset).map((s) => s.id)}`);
    return found;
  };

  before(async () => {
    world = makeWorld();
    const spec = batch(
      world,
      "b1",
      ["anvil", "crate", { id: "barrel", kind: "prop", params: { concept: { crash: true } } }],
      [
        stage("concept", { gate: "owner", params: { files: ["front.png"] } }),
        stage("shape", { needs: ["concept"], params: { files: ["model.glb"] } }),
      ],
    );
    assert.equal(addBatch(world, spec).code, 0);
    cli(world, "run");

    const now = Date.now();
    const iso = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
    const instance = (name: string, more: object) => ({
      version: 2,
      name,
      provider: "runpod",
      id: `pod-${name}`,
      batch: "b1",
      round: "r1",
      worker: "fake",
      stages: ["shape"],
      gpu_type: "NVIDIA GeForce RTX 4090",
      gpu_count: 1,
      price_per_hour: 0.9,
      projected_seconds: 600,
      jobs: [],
      sampled: [],
      ...more,
    });
    const rentals = join(world.store, "_pipeline", "rentals", "instances");
    writeJson(join(world.store, "_pipeline", "settings.json"), { rentals: { enabled: true, ceiling: 50 } });
    writeJson(
      join(rentals, "done.json"),
      instance("done", { created_at: iso(7200), running_at: iso(7140), deleted_at: iso(3600) }),
    );
    writeJson(
      join(rentals, "left.json"),
      instance("left", { created_at: iso(3600), running_at: iso(3540), deleted_at: null }),
    );

    const root = tempDir("dashboard-steps");
    legacy = join(root, "legacy");
    mkdirSync(legacy);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      projects: [
        { id: "demo", store: world.store },
        { id: "old", store: legacy },
      ],
    });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], {
      stdio: process.env.DASHBOARD_TEST_LOG ? "inherit" : "ignore",
    });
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

  test("each stage and its gate is a step with its state, times, files and the reason it waits", async () => {
    const report = await steps();
    assert.equal(report.runner, true);
    assert.deepEqual(
      stepsOf(report, "anvil").map((s) => `${s.id} ${s.kind} ${s.state}`),
      ["concept stage done", "concept.gate gate queued", "shape stage queued", "shape.gate gate queued"],
    );
    const concept = step(report, "anvil", "concept");
    assert.equal(concept.round, "r1");
    assert.ok(concept.started_at && concept.ended_at && concept.started_at <= concept.ended_at);
    assert.deepEqual(
      concept.outputs.map((f) => [f.name, f.media, f.url]),
      [["front.png", "image", "/p/demo/file/anvil/concept/r1/front.png"]],
    );
    const approval = step(report, "anvil", "concept.gate");
    assert.equal(approval.label, "owner approval");
    assert.match(approval.detail, /waits for the owner/);
    assert.match(step(report, "anvil", "shape").detail, /concept is checked, its gate needs approved/);

    const crashed = step(report, "barrel", "concept");
    assert.equal(crashed.state, "failed");
    assert.ok(crashed.error, "a failed step names its error");
    assert.match(crashed.log ?? "", /fake worker: concept of barrel/);
  });

  test("a stage's output file is served for its preview", async () => {
    const report = await steps();
    const [front] = step(report, "anvil", "concept").outputs;
    const response = await fetch(base + (front?.url ?? ""));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /front\.png of anvil/);
    assert.equal((await fetch(`${base}/p/demo/file/_pipeline/settings.json`)).status, 404);
    assert.equal((await fetch(`${base}/p/demo/file/..%2F..%2Fetc%2Fpasswd`)).status, 404);
  });

  test("approving a stage queues the next one, and changing its file voids the approval", async () => {
    const response = await fetch(`${base}/p/demo/api/stage-reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asset: "anvil", round: "r1", stage: "concept", decision: "approved", comment: "" }),
    });
    assert.equal(response.status, 200, await response.clone().text());

    let report = await steps();
    const approval = step(report, "anvil", "concept.gate");
    assert.equal(approval.state, "done");
    assert.deepEqual(
      approval.decisions.map((d) => d.decision),
      ["approved"],
    );
    const shape = step(report, "anvil", "shape");
    assert.equal(shape.state, "queued");
    assert.equal(shape.detail, "ready to run");
    assert.deepEqual(
      shape.inputs.map((f) => [f.name, f.path]),
      [["concept/front.png", "anvil/concept/r1/front.png"]],
    );

    writeFileSync(join(world.store, "anvil", "concept", "r1", "front.png"), "edited by hand");
    report = await steps();
    const voided = step(report, "anvil", "concept.gate");
    assert.equal(voided.state, "queued");
    assert.match(voided.detail, /approval void: concept\/r1\/front\.png changed/);
    assert.equal(step(report, "anvil", "shape").state, "queued");
    assert.notEqual(step(report, "anvil", "shape").detail, "ready to run");
  });

  test("a review is refused for a store the runner does not own", async () => {
    const response = await fetch(`${base}/p/old/api/stage-reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asset: "anvil", round: "r1", stage: "concept", decision: "approved", comment: "" }),
    });
    assert.equal(response.status, 409);
    const report = await steps("old");
    assert.equal(report.runner, false);
    assert.match(report.reason ?? "", /not a runner store/);
  });

  test("in a browser, at desktop and phone sizes, a run opens on its steps and its stage is approved", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      for (const viewport of VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-360")) {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/demo/runs`, "document.querySelector('.run')");
        assert.equal(
          await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
          true,
          `${viewport.name}: the runs page scrolls sideways`,
        );
        assert.match(
          await browser.evaluate<string>("document.querySelector('.rentals [role=alert]')?.textContent ?? ''"),
          /1 rented GPU is still running/,
        );
        await browser.evaluate(`document.querySelector('[data-run="crate|b1"] [data-action=toggle-run]').click()`);
        await browser.until("document.querySelector('.step')", "the steps of crate");
        assert.ok(
          await browser.evaluate<boolean>(
            "[...document.querySelectorAll('.step img')].some((i) => i.getAttribute('src').endsWith('/crate/concept/r1/front.png'))",
          ),
          `${viewport.name}: the concept output is previewed`,
        );
        assert.equal(
          await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
          true,
          `${viewport.name}: an open run scrolls sideways`,
        );
      }
      await browser.evaluate(
        `document.querySelector('[data-step="crate|r1|concept"] [data-action=step-approve]').click()`,
      );
      await browser.until("!document.querySelector('[data-step=\"crate|r1|concept\"]')", "the approval to land");
      const report = await steps();
      assert.equal(step(report, "crate", "concept.gate").state, "done");
      assert.equal(step(report, "crate", "shape").detail, "ready to run");
    } finally {
      await browser.close();
    }
  });

  test("rented GPUs show their state and cost against the ceiling, and a forgotten one is flagged", async () => {
    const { rentals } = await steps();
    assert.equal(rentals.ceiling, 50);
    const byName = Object.fromEntries(rentals.instances.map((i) => [i.name, i]));
    assert.equal(byName.done?.state, "deleted");
    assert.equal(byName.done?.forgotten, false);
    assert.ok(Math.abs((byName.done?.cost ?? 0) - 0.9) < 0.01);
    assert.equal(byName.left?.state, "running");
    assert.equal(byName.left?.forgotten, true, "its batch is not running, yet the instance is");
    assert.equal(byName.left?.gpu_type, "NVIDIA GeForce RTX 4090");
    assert.ok(Math.abs(rentals.spent - 1.8) < 0.01, `spent ${rentals.spent}`);
  });
});
