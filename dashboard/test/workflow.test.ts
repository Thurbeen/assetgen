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
import { Browser, findChromium, openGraph, VIEWPORTS } from "./browser.ts";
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

  const skip = findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks";
  const showSteps = `document.querySelector('[data-action="workflow-steps"]')`;

  test("the page opens on the stages, one row each with its state chip; show steps opens the graph with the same chip, and stays chosen", {
    skip,
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.workflow-simple [data-row]')");
      const chipOf = (scope: string) =>
        `(() => { const c = document.querySelector('${scope} .state-chip, ${scope} [data-state]'); return c && [c.dataset.state, c.textContent.trim()]; })()`;
      const simple = await browser.evaluate<{ graph: boolean; rows: string[]; reason: string }>(`({
        graph: Boolean(document.querySelector('.graph-node')),
        rows: [...document.querySelectorAll('[data-row]')].map((r) => r.querySelector('.row-label').textContent.trim()),
        reason: document.querySelector('[data-row="batch-a"] .row-reason')?.textContent.trim() ?? '',
      })`);
      assert.equal(simple.graph, false, "the graph waits behind show steps");
      assert.ok(
        simple.rows.includes("Previews") && simple.rows.includes("Batch A: concept and views"),
        simple.rows.join(),
      );
      assert.ok(simple.rows.includes("Adapter loop"), `steps outside the pipeline keep a row: ${simple.rows.join()}`);
      assert.match(simple.reason, /waits for a rental/);
      const row = await browser.evaluate<[string, string]>(chipOf('[data-row="gate-1"]'));
      assert.deepEqual(
        await browser.evaluate(chipOf('[data-row="gate-2"]')),
        ["waiting-for-you", "waiting for you"],
        "each gate of the pipeline is its own row",
      );
      assert.deepEqual(row, ["waiting-for-you", "waiting for you"]);

      await browser.evaluate(`${showSteps}.focus(); ${showSteps}.click()`);
      await browser.until("document.querySelector('.graph-node')", "the graph");
      assert.equal(
        await browser.evaluate<string>("document.activeElement.id"),
        "workflow-toggle",
        "the toggle keeps focus",
      );
      const node = await browser.evaluate<[string, string]>(chipOf('[data-node="gate-1"]'));
      assert.equal(node[0], row[0]);
      assert.match(node[1], /waiting for you/);

      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.graph-node')");
      assert.ok(
        await browser.evaluate(`document.querySelector('[data-action="workflow-simple"]')`),
        "the graph is remembered",
      );

      await browser.open(`${base}/p/demo/runs`, "document.querySelector('[data-run]')");
      assert.deepEqual(await browser.evaluate(chipOf('[data-run="kettle|b1"]')), [
        "waiting-for-you",
        "waiting for you",
      ]);
    } finally {
      await browser.close();
    }
  });

  test("keyboard focus on the graph survives a live update, so the next key still zooms", { skip }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await openGraph(browser, `${base}/p/demo/workflow`);
      await browser.evaluate(`document.querySelector('.graph-canvas').focus()`);
      const spent = `document.querySelector('.spend-card .kpi').textContent`;
      const before = await browser.evaluate<string>(spent);
      rental(world, "d", { stages: ["views"], deleted_at: new Date(Date.now() - 1_000_000).toISOString() });
      await browser.until(`${spent} !== ${JSON.stringify(before)}`, "the live update to repaint the page", 15000);
      assert.equal(await browser.evaluate<boolean>(`document.activeElement.matches('.graph-canvas')`), true);
      const fitted = await browser.evaluate<string>(viewBox);
      await browser.key("+");
      assert.notEqual(await browser.evaluate<string>(viewBox), fitted, "+ zooms in after the update");
    } finally {
      await browser.close();
    }
  });

  test("panning stops once the graph's edge reaches the edge of the view", { skip }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await openGraph(browser, `${base}/p/demo/workflow`);
      await browser.evaluate(`document.querySelector('[data-action="graph-zoom-in"]').click()`);
      await browser.evaluate(`document.querySelector('.graph-canvas').focus()`);
      const seen = `(() => {
        const svg = document.querySelector('.graph-canvas svg');
        const [x, y, w, h] = svg.getAttribute('viewBox').split(' ').map(Number);
        const box = svg.getBBox();
        return { x, y, w, h, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
      })()`;
      type Seen = {
        x: number;
        y: number;
        w: number;
        h: number;
        left: number;
        top: number;
        right: number;
        bottom: number;
      };
      for (let i = 0; i < 60; i++) await browser.key("ArrowRight");
      for (let i = 0; i < 60; i++) await browser.key("ArrowDown");
      const far = await browser.evaluate<Seen>(seen);
      await browser.key("ArrowRight");
      assert.deepEqual(await browser.evaluate<Seen>(seen), far, "a further pan does nothing");
      assert.ok(
        far.x < far.right && far.x + far.w >= far.right,
        `the right edge stays in view: ${JSON.stringify(far)}`,
      );
      assert.ok(far.y < far.bottom, `the graph stays in view: ${JSON.stringify(far)}`);
      for (let i = 0; i < 120; i++) await browser.key("ArrowLeft");
      for (let i = 0; i < 120; i++) await browser.key("ArrowUp");
      const near = await browser.evaluate<Seen>(seen);
      assert.ok(
        near.x <= near.left && near.x + near.w > near.left,
        `the left edge stays in view: ${JSON.stringify(near)}`,
      );
      assert.ok(near.y <= near.top, `the top edge stays in view: ${JSON.stringify(near)}`);
    } finally {
      await browser.close();
    }
  });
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
        await openGraph(browser, `${base}/p/demo/workflow`);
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
            rentalWait: document.querySelector('[data-node="concept"]')?.getAttribute('aria-label') ?? null,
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
        assert.match(seen.rentalWait ?? "", /Blocked: .*waits for a rental/);
        assert.deepEqual(seen.counts["gate-1"], ["1 waiting for you", "2 done"]);
        assert.deepEqual(seen.counts["gate-2"], ["1 waiting for you", "1 blocked"]);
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
        await openGraph(browser, `${base}/p/bare/workflow`);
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
      await openGraph(browser, `${base}/p/demo/workflow`);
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
      await openGraph(browser, `${base}/p/demo/workflow`);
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

  test("a gate's panel sends the decision to Review, and the graph stays where it was when its counts change", {
    skip,
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await openGraph(browser, `${base}/p/demo/workflow`);
      await browser.evaluate(`document.querySelector('[data-action="graph-zoom-in"]').click()`);
      const origin = `${viewBox}.split(' ').slice(0, 2).join(' ')`;
      await browser.evaluate(`document.querySelector('[data-node="gate-1"]').focus()`);
      await browser.key("Enter");
      await browser.until(`document.querySelector('.graph-panel a[href*="/review?asset="]')`, "the link to Review");
      const zoomed = await browser.evaluate<string>(origin);
      assert.equal(
        await browser.evaluate<number>(`document.querySelectorAll('.graph-panel [data-action^="step-"]').length`),
        0,
      );
      const asset = new URL(
        await browser.evaluate<string>(`document.querySelector('.graph-panel a[href*="/review?asset="]').href`),
      ).searchParams.get("asset");
      const inbox = (await (await fetch(`${base}/p/demo/api/inbox`)).json()) as {
        groups: { items: { asset: string; round: string; stage: string }[] }[];
      };
      const item = inbox.groups.flatMap((g) => g.items).find((i) => i.asset === asset);
      assert.ok(item, `${asset} waits in Review`);
      const decided = await fetch(`${base}/p/demo/api/stage-reviews`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asset, round: item.round, stage: item.stage, decision: "approved", comment: "" }),
      });
      assert.equal(decided.status, 200, await decided.text());
      await browser.until(
        `!document.querySelector('[data-node="gate-1"] [data-count="waiting-for-you"]')`,
        "the gate to have nothing waiting",
      );
      assert.equal(await browser.evaluate<string>(origin), zoomed, "the view is kept");
      assert.ok(await browser.evaluate(`document.querySelector('.graph-panel h2')`), "the selection is kept");
    } finally {
      await browser.close();
    }
  });
});
