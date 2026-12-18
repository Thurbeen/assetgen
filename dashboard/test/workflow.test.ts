import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  fakeWorker,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { recordReview } from "../../core/src/runner/reviews.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");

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

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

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
    writeJson(join(world.store, "_pipeline", "settings.json"), { rentals: { enabled: true, ceiling: 50 } });
    rental(world, "a", { stages: ["concept"], deleted_at: new Date(Date.now() - 3_000_000).toISOString() });
    rental(world, "b", { stages: ["shape"], deleted_at: null });

    const config = join(tempDir("dashboard-workflow"), "dashboard.json");
    writeJson(config, { projects: [{ id: "demo", store: world.store }] });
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

  test("the API lists who waits at each gate, with a link to the run to review", async () => {
    const report = await workflow();
    const waiting = (id: string) => report.gates.find((gate) => gate.id === id)?.waiting ?? [];
    assert.deepEqual(
      waiting("gate-1").map((w) => [w.asset, w.url]),
      [["kettle", "/p/demo/runs?run=kettle%7Cb1"]],
    );
    assert.deepEqual(
      waiting("gate-2").map((w) => [w.asset, w.candidates]),
      [["lamp", 2]],
    );
    assert.equal(report.rentals.warning, true);
    const adapters = report.lanes.find((lane) => lane.id === "adapters")?.adapters ?? [];
    assert.deepEqual(
      adapters.map((loop) => [loop.loop, loop.kept?.round, loop.rounds.map((r) => [r.round, r.state, r.url])]),
      [["turn", 1, [[1, "keep", "/p/demo/runs?run=turn-1%7Cadapters-turn-1"]]]],
    );
    const summary = (await (await fetch(`${base}/p/demo/api/summary`)).json()) as { counts: { waitingOnUser: number } };
    assert.equal(summary.counts.waitingOnUser, 2, "the nav count is what the gate cards list");
  });

  const viewports = VIEWPORTS.filter((v) => v.name === "laptop" || v.name === "phone-390");
  for (const viewport of viewports)
    test(`at ${viewport.width} px every lane and both gates show, with no sideways scroll`, {
      skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
    }, async () => {
      const browser = await Browser.launch(findChromium() as string);
      try {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.lane')");
        const seen = await browser.evaluate<{
          wide: boolean;
          lanes: string[];
          hidden: string[];
          gates: Record<string, string>;
          planned: string[];
          errors: number;
          warning: boolean;
          pods: Record<string, string>;
          outside: string[];
          rounds: Record<string, string>;
        }>(`(() => {
          const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const lanes = [...document.querySelectorAll('.lane')];
          return {
            wide: document.documentElement.scrollWidth > innerWidth,
            lanes: lanes.map((l) => l.dataset.lane),
            hidden: lanes.filter((l) => !shown(l)).map((l) => l.dataset.lane),
            gates: Object.fromEntries([...document.querySelectorAll('[data-gate]')].filter(shown).map((g) => [g.dataset.gate, g.querySelector('.count')?.textContent ?? ''])),
            planned: lanes.filter((l) => l.classList.contains('planned')).map((l) => l.dataset.lane),
            errors: document.querySelectorAll('.lane.planned .alert, .lane.planned .s-failed').length,
            warning: Boolean(document.querySelector('.ceiling-warning')),
            outside: [...document.querySelectorAll('.outside [data-asset]')].filter(shown).map((a) => a.dataset.asset),
            pods: Object.fromEntries([...document.querySelectorAll('[data-pod]')].map((p) => [p.dataset.pod, p.textContent])),
            rounds: Object.fromEntries([...document.querySelectorAll('[data-lane="adapters"] [data-adapter-round]')].filter(shown).map((r) => [r.dataset.adapterRound, r.textContent])),
          };
        })()`);
        assert.equal(seen.wide, false, "no horizontal scroll");
        assert.deepEqual(seen.lanes, ["previews", "batch-a", "cutout", "batch-b", "cpu", "adapters"]);
        assert.deepEqual(seen.hidden, []);
        assert.deepEqual(seen.gates, { "gate-1": "1", "gate-2": "1" });
        assert.deepEqual(seen.planned, ["cpu"]);
        assert.match(seen.rounds["turn-1"] ?? "", /Round 1 [0-9a-f]{12}\s*keep/);
        assert.equal(seen.errors, 0, "a planned lane is not an error");
        assert.equal(seen.warning, true, "spent is past 80 % of the ceiling");
        assert.match(seen.pods.a ?? "", /deleted/);
        assert.doesNotMatch(seen.pods.a ?? "", /running/);
        assert.match(seen.pods.b ?? "", /running/);
        assert.deepEqual(seen.outside, ["jar"], "an asset in no lane still shows");

        await browser.evaluate(`document.querySelector('[data-gate="gate-1"] a[data-waiting="kettle"]').click()`);
        await browser.until(
          `location.pathname.endsWith('/runs') && document.querySelector('.run[data-run="kettle|b1"] [data-action="step-approve"]')`,
          "kettle's run to open with its approval",
        );
        await browser.until(
          `(() => { const r = document.querySelector('.run[data-run="kettle|b1"] .step-actions').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`,
          "kettle's run to scroll into view",
        );
        await browser.evaluate(
          `[...document.querySelectorAll('a[data-nav][href$="/workflow"]')].find((a) => a.getBoundingClientRect().width > 0).click()`,
        );
        await browser.until(
          `document.querySelector('[data-gate="gate-2"] a[data-waiting="lamp"]')`,
          "the workflow page again",
        );
        await browser.evaluate(`document.querySelector('[data-gate="gate-2"] a[data-waiting="lamp"]').click()`);
        await browser.until(
          `(() => { const el = document.querySelector('.run[data-run="lamp|b1"] .step-actions'); if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`,
          "lamp's approve action in view on a second visit",
        );
      } finally {
        await browser.close();
      }
    });
});
