import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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
  assets: { asset: string; state: string; url: string }[];
};
type Graph = { nodes: GraphNode[]; edges: { from: string; to: string }[] };

const fakeFleet = (dir: string) => {
  const tasks = join(dir, "tasks.json");
  const task = (name: string, project: string, step: string) => ({
    metadata: {
      name,
      labels: { "assetsmith.dev/project": project, "assetsmith.dev/role": "generation", "example/step": step },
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

    const folder = tempDir("dashboard-workflow");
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
      [
        [
          "turn",
          1,
          [
            [1, "keep", "/p/demo/runs?run=turn-1%7Cadapters-turn-1"],
            [2, "training", "/p/demo/runs?run=turn-2%7Cadapters-turn-2"],
          ],
        ],
      ],
    );
    const summary = (await (await fetch(`${base}/p/demo/api/summary`)).json()) as { counts: { waitingOnUser: number } };
    assert.equal(summary.counts.waitingOnUser, 2, "the nav count is what the gate cards list");
  });

  const graph = async (): Promise<Graph> => {
    const response = await fetch(`${base}/p/demo/api/workflow/graph`);
    assert.equal(response.status, 200);
    return (await response.json()) as Graph;
  };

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
        ?.assets.filter((a) => a.state === "waits-for-rental")
        .map((a) => a.asset),
      ["mug"],
    );
    const at = (id: string) => nodes.find((node) => node.id === id) as GraphNode;
    assert.equal(at("gate-1").counts.waiting, 1);
    assert.equal(at("gate-2").counts.waiting, 1);
    assert.equal(at("polish").counts.failed, 1);
    assert.deepEqual(
      at("concept").agents.map((agent) => [agent.name, agent.role]),
      [["drawer", "generation"]],
    );
    assert.deepEqual(at("preview").agents, []);
    assert.equal(at("gate-1").links.gate, "/p/demo/runs?run=kettle%7Cb1");
    assert.equal(at("gate-1").links.review, "/p/demo/review/all?assets=kettle");
    assert.equal(at("preview").links.runs, "/p/demo/runs");
    assert.deepEqual(
      at("gate-1")
        .assets.filter((asset) => asset.state === "waiting")
        .map((asset) => [asset.asset, asset.url]),
      [["kettle", "/p/demo/runs?run=kettle%7Cb1"]],
    );
  });

  const skip = findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks";
  const ORDER = ["preview", "train", "polish", "gate-1", "concept", "cutout", "gate-2", "shape"];
  const viewBox = `document.querySelector('.graph-canvas svg').getAttribute('viewBox')`;
  const viewports = VIEWPORTS.filter((v) => v.name === "laptop" || v.name === "phone-360");
  for (const viewport of viewports)
    test(`at ${viewport.width} px the graph shows the nodes, their counts and agents, and nothing overflows`, {
      skip,
    }, async () => {
      const browser = await Browser.launch(findChromium() as string);
      try {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.graph-node')");
        const seen = await browser.evaluate<{
          wide: boolean;
          nodes: string[];
          planned: string[];
          rentalWait: string | null;
          edges: string[];
          counts: Record<string, string[]>;
          label: string;
          chip: string | null;
          lanes: number;
          where: Record<string, string>;
          warning: boolean;
        }>(`(() => {
          const nodes = [...document.querySelectorAll('.graph-node:not(.planned)')];
          return {
            wide: document.documentElement.scrollWidth > innerWidth,
            nodes: nodes.map((n) => n.dataset.node),
            planned: [...document.querySelectorAll('.graph-node.planned')].map((n) => n.dataset.node),
            rentalWait: document.querySelector('[data-node="concept"] [data-count="waits-for-rental"]')?.textContent.trim() ?? null,
            edges: [...document.querySelectorAll('.graph-edge')].map((e) => e.dataset.edge),
            counts: Object.fromEntries(nodes.map((n) => [n.dataset.node, [...n.querySelectorAll('[data-count]')].map((c) => c.textContent.trim())])),
            label: document.querySelector('[data-node="gate-1"]').getAttribute('aria-label'),
            chip: document.querySelector('[data-node="concept"] [data-agent="drawer"]')?.textContent ?? null,
            lanes: document.querySelectorAll('.lane').length,
            where: Object.fromEntries(nodes.map((n) => [n.dataset.node, n.dataset.where])),
            warning: Boolean(document.querySelector('.ceiling-warning')),
          };
        })()`);
        assert.equal(seen.wide, false, "no horizontal scroll");
        assert.deepEqual(seen.nodes, ORDER);
        assert.ok(seen.edges.includes("gate-1>concept") && seen.edges.includes("cutout>gate-2"), seen.edges.join());
        assert.ok(seen.planned.includes("views") && seen.planned.includes("bake"), "planned stages show");
        assert.equal(seen.rentalWait, "1 waits for a rental");
        assert.deepEqual(seen.counts["gate-1"], ["1 waiting", "2 done"]);
        assert.deepEqual(seen.counts["gate-2"], ["1 waiting", "1 blocked"]);
        assert.deepEqual(seen.counts.polish, ["1 failed"]);
        assert.match(seen.label, /Gate 1: pick a design.*your gate.*1 waiting/);
        assert.match(seen.chip ?? "", /drawer/);
        assert.equal(seen.lanes, 0, "the lane page is gone");
        assert.equal(seen.where.concept, "rental");
        assert.equal(seen.where.preview, "local");
        assert.equal(seen.warning, true, "spent is past 80 % of the ceiling");

        await browser.evaluate(`document.querySelector('.graph-canvas').focus()`);
        const fitted = await browser.evaluate<string>(viewBox);
        await browser.key("+");
        const zoomed = await browser.evaluate<string>(viewBox);
        assert.notEqual(zoomed, fitted, "+ zooms in");
        await browser.key("-");
        await browser.key("-");
        const out = await browser.evaluate<string>(viewBox);
        assert.notEqual(out, zoomed, "- zooms out");
        await browser.key("ArrowRight");
        assert.notEqual(await browser.evaluate<string>(viewBox), out, "an arrow pans");
        await browser.key("0");
        assert.equal(await browser.evaluate<string>(viewBox), fitted, "0 fits");
        await browser.evaluate(`document.querySelector('[data-action="graph-zoom-in"]').click()`);
        assert.notEqual(await browser.evaluate<string>(viewBox), fitted, "Zoom in zooms in");
        await browser.evaluate(`document.querySelector('[data-action="graph-fit"]').click()`);
        assert.equal(await browser.evaluate<string>(viewBox), fitted, "Fit fits");

        if (viewport.touch) {
          const small = await browser.evaluate<string[]>(
            `[...document.querySelectorAll('.graph-node, .graph-tools button')].map((e) => ({ n: e.dataset.node || e.textContent.trim(), r: e.getBoundingClientRect() })).filter((x) => x.r.width < 44 || x.r.height < 44).map((x) => x.n + ' ' + Math.round(x.r.width) + 'x' + Math.round(x.r.height))`,
          );
          assert.deepEqual(small, [], "nodes and buttons are 44 px targets");
        }

        let reached = false;
        for (let i = 0; i < 40 && !reached; i++) {
          await browser.key("Tab");
          reached = await browser.evaluate<boolean>(`document.activeElement.matches('.graph-node')`);
        }
        assert.ok(reached, "Tab reaches a node");
        assert.equal(await browser.evaluate<string>(`document.activeElement.dataset.node`), "preview");
        await browser.key("Enter");
        await browser.until(`document.querySelector('.graph-panel [data-asset="kettle"]')`, "the panel to list kettle");
        assert.match(
          await browser.evaluate<string>(`document.querySelector('.graph-panel h2').textContent`),
          /preview/,
        );
        assert.equal(
          await browser.evaluate<string>(`document.activeElement.dataset.node`),
          "preview",
          "focus stays on the node",
        );
      } finally {
        await browser.close();
      }
    });

  for (const viewport of [
    { name: "desktop-1300", width: 1300, height: 700, touch: false },
    { name: "phone-360x740", width: 360, height: 740, touch: true },
  ])
    test(`at ${viewport.name} an empty store opens its planned pipeline at a readable size`, { skip }, async () => {
      const browser = await Browser.launch(findChromium() as string);
      try {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/bare/workflow`, "document.querySelector('.graph-node')");
        const seen = await browser.evaluate<{ label: number; nodes: number; notice: string }>(`(() => {
          const labels = [...document.querySelectorAll('.graph-node .node-label')];
          return {
            label: Math.min(...labels.map((l) => l.getBoundingClientRect().height)),
            nodes: labels.length,
            notice: [...document.querySelectorAll('.note')].map((n) => n.textContent.trim()).find((t) => t.startsWith('Nothing has run')) ?? '',
          };
        })()`);
        assert.ok(seen.nodes > 10, "the whole pipeline is drawn");
        assert.ok(seen.label >= 12, `node labels are ${seen.label} px high`);
        assert.equal(seen.notice, "Nothing has run yet: every stage is planned.");
      } finally {
        await browser.close();
      }
    });

  test("a project where something has run does not say that every stage is planned", { skip }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.graph-node')");
      const notice = await browser.evaluate<boolean>(
        `[...document.querySelectorAll('.note')].some((n) => n.textContent.trim().startsWith('Nothing has run'))`,
      );
      assert.equal(notice, false);
    } finally {
      await browser.close();
    }
  });

  test("a pod that stops while another starts, with the same counts, updates the open panel", { skip }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.graph-node')");
      await browser.evaluate(
        `document.querySelector('[data-node="shape"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
      );
      const pod = (name: string) => `document.querySelector('.graph-panel [data-pod="${name}"]')?.textContent`;
      await browser.until(`${pod("b")}.includes('running')`, "pod b running");
      rental(world, "b", { stages: ["shape"], deleted_at: new Date().toISOString() });
      rental(world, "c", { stages: ["shape"], deleted_at: null });
      await browser.until(
        `${pod("b")}.includes('deleted') && ${pod("c")}.includes('running')`,
        "the pods to change",
        15000,
      );
    } finally {
      await browser.close();
    }
  });

  test("a gate's panel keeps its actions, and the graph stays where it was when its counts change", {
    skip,
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.graph-node')");
      await browser.evaluate(`document.querySelector('[data-action="graph-zoom-in"]').click()`);
      const origin = `${viewBox}.split(' ').slice(0, 2).join(' ')`;
      await browser.evaluate(`document.querySelector('[data-node="gate-1"]').focus()`);
      await browser.key("Enter");
      await browser.until(`document.querySelector('.graph-panel [data-action="step-approve"]')`, "the approve action");
      const zoomed = await browser.evaluate<string>(origin);
      assert.ok(await browser.evaluate(`document.querySelector('.graph-panel [data-action="step-redo"]')`));
      await browser.evaluate(`document.querySelector('.graph-panel [data-action="step-approve"]').click()`);
      await browser.until(
        `!document.querySelector('[data-node="gate-1"] [data-count="waiting"]')`,
        "the gate to have nothing waiting",
      );
      assert.equal(await browser.evaluate<string>(origin), zoomed, "the view is kept");
      assert.ok(await browser.evaluate(`document.querySelector('.graph-panel h2')`), "the selection is kept");
    } finally {
      await browser.close();
    }
  });
});
