import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { globSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { existsSync } from "node:fs";
import {
  addBatch,
  batch,
  cli,
  cliStart,
  fakeWorker,
  leaveARunningJob,
  makeWorld,
  redoAnsweredByAnotherBatch,
  stage,
  tempDir,
  until,
  type World,
} from "../../core/test/runner/support.ts";
import { liveStore } from "../../core/test/live-store.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { queueShapeTries } from "../../core/test/rental/shape-tries-fixture.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

type StepFile = { name: string; path: string; sha256: string; media: string; url: string };
type Step = {
  id: string;
  stage: string;
  kind: "stage" | "gate";
  label: string;
  state: "queued" | "running" | "stopped" | "done" | "failed";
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
  placement?: string;
  rental?: { name: string; gpu_type: string; state: string; cost: number; transfers: Transfers };
  progress?: {
    step?: number;
    total?: number;
    unit?: string;
    series: Record<string, [number, number][]>;
    samples: StepFile[];
    gpu_memory_mib?: number;
  };
  metrics?: Record<string, unknown>;
  tries?: { automatic: number; tries: { try: number; score: number }[] };
};
type RunCounts = { failed: number; running: number };
type Transfers = { files: number; bytes: number; retries: number };
type Report = {
  runner: boolean;
  live: boolean;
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
      transfers: Transfers;
    }[];
  };
};

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const FIXTURE_AGE_MS = 60_000;

describe("every step of every run, through the dashboard", () => {
  let world: World;
  let gate2: World;
  let shapeTries: World;
  let training: World;
  let stopped: World;
  let answered: World;
  let trainingRun: ReturnType<typeof cliStart>;
  let legacy: string;
  let live: ReturnType<typeof liveStore>;
  let base: string;
  let rentalsWrittenAt: number;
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

    rentalsWrittenAt = Date.now() - FIXTURE_AGE_MS;
    const iso = (secondsAgo: number) => new Date(rentalsWrittenAt - secondsAgo * 1000).toISOString();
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
      join(rentals, "garbled.json"),
      instance("garbled", { created_at: "yesterday", running_at: null, deleted_at: null }),
    );
    writeJson(
      join(rentals, "left.json"),
      instance("left", {
        created_at: iso(3600),
        running_at: iso(3540),
        deleted_at: null,
        transfers: { files: 2, bytes: 1500, retries: 1 },
      }),
    );

    training = makeWorld();
    const release = join(training.store, "..", "release-training");
    const trainingBatch = batch(
      training,
      "t1",
      ["style"],
      [
        stage("train", {
          gate: "owner",
          params: {
            files: ["adapter.safetensors", "sample-final.png"],
            hold_until_file: release,
            progress: {
              step: 300,
              total: 1000,
              unit: "step",
              series: {
                loss: [
                  [100, 0.9],
                  [200, 0.6],
                  [300, 0.45],
                ],
              },
              samples: ["checkpoints/step-300.png"],
              gpu_memory_mib: 7100,
            },
            metrics: {
              seconds: 1800,
              gpu_memory_mib: 7300,
              dataset: {
                files: [
                  { path: "style/concept/r1/front.png", sha256: "a".repeat(64), held_out: false },
                  { path: "lamp/concept/r1/front.png", sha256: "b".repeat(64), held_out: true },
                ],
              },
              evaluation: {
                "QA findings per image": { baseline: 1.4, candidate: 0.6 },
                "held-out score": { baseline: 0.71, candidate: 0.83 },
              },
              verdict: "better than the baseline",
            },
          },
        }),
      ],
    );
    assert.equal(addBatch(training, trainingBatch).code, 0);
    trainingRun = cliStart(training, "run");
    await until(() => existsSync(join(training.store, "_pipeline", "jobs")), "the training job to start");

    stopped = makeWorld();
    const stoppedRelease = join(stopped.store, "..", "release-stopped");
    assert.equal(
      addBatch(
        stopped,
        batch(stopped, "turns-1", ["lantern"], [stage("train", { params: { hold_until_file: stoppedRelease } })]),
      ).code,
      0,
    );
    await leaveARunningJob(stopped);
    writeFileSync(stoppedRelease, "");
    assert.equal(cli(stopped, "stop", "--batch", "turns-1", "--reason", "the owner needs the card").code, 0);

    answered = makeWorld();
    redoAnsweredByAnotherBatch(answered);

    gate2 = makeWorld();
    const cutouts = batch(
      gate2,
      "a1",
      ["scout"],
      [stage("cutout", { gate: "owner", params: { files: ["seed-1.cutout.png", "seed-2.cutout.png"] } })],
    );
    assert.equal(addBatch(gate2, cutouts).code, 0);
    cli(gate2, "run");

    shapeTries = makeWorld();
    await queueShapeTries(shapeTries);
    cli(shapeTries, "run");

    const root = tempDir("dashboard-steps");
    const batchB = join(root, "batch-b.json");
    writeJson(batchB, {
      version: 2,
      name: "b",
      project: "Demo",
      round: "r1",
      workers: { fake: fakeWorker(gate2) },
      stages: [stage("shape", { params: { files: ["shape.txt"] } })],
    });
    legacy = join(root, "legacy");
    mkdirSync(legacy);
    live = liveStore();
    const config = join(root, "dashboard.json");
    writeJson(config, {
      projects: [
        { id: "demo", store: world.store },
        { id: "old", store: legacy },
        { id: "gate2", store: gate2.store, batch_b: batchB },
        { id: "tries", store: shapeTries.store },
        { id: "stopped", store: stopped.store },
        { id: "answered", store: answered.store },
        { id: "live", store: live.store, qa: { findings: live.findings, reviewed: live.reviewed } },
        {
          id: "train",
          store: training.store,
          steps: { labels: { train: "Style training" }, gates: { owner: "Owner verdict" } },
        },
      ],
    });
    ({ server, base } = await startDashboard(["--config", config]));
  });

  after(() => {
    server?.kill();
    trainingRun?.child.kill();
  });

  test("reading the steps writes nothing to the store", async () => {
    const snapshot = () =>
      globSync("**/*", { cwd: world.store })
        .sort()
        .map((file) => {
          const { mtimeMs, size } = statSync(join(world.store, file));
          return `${file} ${mtimeMs} ${size}`;
        });
    const before = snapshot();
    await steps();
    await fetch(`${base}/p/demo/api/summary`);
    assert.deepEqual(snapshot(), before);
  });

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
    assert.equal(approval.ended_at, undefined, "a gate still waiting has no decision time");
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
    writeFileSync(join(world.store, "_pipeline", "private.png"), "not an asset file");
    symlinkSync(join(world.store, "_pipeline"), join(world.store, "anvil", "peek"));
    assert.equal((await fetch(`${base}/p/demo/file/anvil/peek/private.png`)).status, 404);
    const jobJson = `_pipeline/jobs/${"0".repeat(64)}/job.json`;
    mkdirSync(join(world.store, "_pipeline", "jobs", "0".repeat(64)), { recursive: true });
    writeFileSync(join(world.store, jobJson), "{}");
    assert.equal((await fetch(`${base}/p/demo/file/${jobJson}`)).status, 404);
  });

  test("approving a stage queues the next one, and changing its file voids the approval", async () => {
    const response = await fetch(`${base}/p/demo/api/stage-reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", origin: base },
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

  test("a redo answered by a later round of another batch shows that round on its run and its gate", async () => {
    const report = await steps("answered");
    const runs = report.assets.find((a) => a.id === "anvil")?.runs ?? [];
    const first = runs.find((run) => run.batch === "a-first")?.steps ?? [];
    assert.deepEqual(
      first.map((s) => `${s.id} ${s.state} ${s.detail}`),
      ["concept done redo answered by r1-2", "concept.gate done redo requested: too dark; answered by r1-2"],
    );
    assert.equal(runs.find((run) => run.batch === "b-second")?.steps[0]?.round, "r1-2");
  });

  test("a review is refused for a store the runner does not own", async () => {
    const response = await fetch(`${base}/p/old/api/stage-reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", origin: base },
      body: JSON.stringify({ asset: "anvil", round: "r1", stage: "concept", decision: "approved", comment: "" }),
    });
    assert.equal(response.status, 409);
    const report = await steps("old");
    assert.equal(report.runner, false);
    assert.match(report.reason ?? "", /not a runner store/);
  });

  test("a live store's runs come from what its pipeline wrote, gzipped, and reading them writes nothing", async () => {
    const snapshot = () =>
      globSync("**/*", { cwd: live.store })
        .sort()
        .map((file) => `${file} ${statSync(join(live.store, file)).mtimeMs}`);
    const before = snapshot();
    const response = await fetch(`${base}/p/live/api/steps`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(response.headers.get("content-encoding"), "gzip");
    const report = (await response.json()) as Report;
    assert.equal(report.live, true);
    const lantern = report.assets.find((a) => a.id === "lantern");
    assert.deepEqual(
      lantern?.runs.find((r) => r.batch === "first")?.steps.map((s) => `${s.id}:${s.state}`),
      ["concept:done", "views:running", "views.qa:failed", "views.gate:queued"],
    );
    const counts = (await (await fetch(`${base}/p/live/api/summary`)).json()) as { counts: { runs: RunCounts } };
    assert.deepEqual(counts.counts.runs, { failed: 2, running: 1 });
    const workflow = (await (await fetch(`${base}/p/live/api/workflow`)).json()) as {
      live: boolean;
      lanes: { id: string; built: boolean }[];
      assets: { asset: string; lane: string | null; stage: string | null; status: string }[];
    };
    assert.equal(workflow.live, true);
    assert.deepEqual(
      workflow.assets.map((a) => [a.asset, a.lane, a.stage, a.status]),
      [
        ["lantern", "views", "views", "failed"],
        ["crate", "concept", "concept", "failed"],
        ["barrel", "concept", "concept", "queued"],
      ],
    );
    assert.deepEqual(
      workflow.lanes
        .filter((l) => l.built)
        .map((l) => l.id)
        .sort(),
      ["concept", "views"],
    );
    assert.deepEqual(snapshot(), before);
  });

  test("in a browser, at desktop and phone sizes, a live run opens on its steps with no runner review buttons", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      for (const viewport of VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-360")) {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/live/runs`, "document.querySelector('[data-run-asset]')");
        await browser.openRunAsset("lantern");
        await browser.evaluate(`document.querySelector('[data-run="lantern|first"] [data-action=toggle-run]').click()`);
        await browser.until(
          "document.querySelectorAll('.step').length === 4",
          `${viewport.name}: the steps of lantern`,
        );
        assert.match(
          await browser.evaluate<string>("document.querySelector('.step.kind-gate.s-failed')?.textContent ?? ''"),
          /the glow spills past the frame/,
        );
        assert.equal(await browser.evaluate<number>("document.querySelectorAll('.step-actions').length"), 0);
        assert.equal(
          await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
          true,
          `${viewport.name}: a live run scrolls sideways`,
        );
      }
    } finally {
      await browser.close();
    }
  });

  test("the summary counts the runs that failed and the runs still running, as the Runs filters do", async () => {
    const counts = async (project: string) =>
      ((await (await fetch(`${base}/p/${project}/api/summary`)).json()) as { counts: { runs: RunCounts } }).counts.runs;
    assert.deepEqual(await counts("demo"), { failed: 1, running: 0 });
    assert.deepEqual(await counts("train"), { failed: 0, running: 1 });
    assert.deepEqual(await counts("old"), { failed: 0, running: 0 });
  });

  test("a stopped job is shown as stopped with its reason, neither running nor failed", async () => {
    const report = await steps("stopped");
    const train = step(report, "lantern", "train");
    assert.equal(train.state, "stopped");
    assert.equal(train.detail, "stopped: the owner needs the card");
    assert.equal(report.assets[0]?.runs[0]?.state, "stopped");
    const counts = (await (await fetch(`${base}/p/stopped/api/summary`)).json()) as { counts: { runs: RunCounts } };
    assert.deepEqual(counts.counts.runs, { failed: 0, running: 0 });
  });

  test("in a browser, Activity sits in the menu at every size, flagged when a run failed or is running", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    const runsLink = (region: string) =>
      `(() => { const a = [...document.querySelectorAll("${region} a[data-nav]")].find((a) => a.getAttribute("href").endsWith("/activity")); if (!a || !a.getBoundingClientRect().height) return null; const c = a.querySelector(".count"); return { count: c?.textContent ?? "", tone: c ? [...c.classList].filter((k) => k !== "count").join(" ") : "", current: a.getAttribute("aria-current") }; })()`;
    try {
      const region = "#side";
      for (const viewport of [
        VIEWPORTS.find((v) => v.name === "desktop"),
        VIEWPORTS.find((v) => v.name === "phone-390"),
      ]) {
        await browser.viewport(viewport as (typeof VIEWPORTS)[number]);
        await browser.open(`${base}/p/demo/assets`, "document.querySelector('.count')");
        await browser.until(`${runsLink(region)}?.count === "1"`, `${viewport?.name}: the failed run on Activity`);
        assert.deepEqual(await browser.evaluate(runsLink(region)), { count: "1", tone: "warn", current: null });
        await browser.open(`${base}/p/train/runs`, "document.querySelector('[data-run-asset]')");
        await browser.evaluate("document.querySelector('.stage-counts').open = true");
        await browser.until(`${runsLink(region)}?.count === "1"`, `${viewport?.name}: the running run on Activity`);
        assert.deepEqual(await browser.evaluate(runsLink(region)), { count: "1", tone: "live", current: "page" });
        const layout = await browser.evaluate<{ head: number; wrapped: string[] }>(
          `(() => ({ head: Math.round(document.querySelector(".run-asset-head").getBoundingClientRect().height), wrapped: [...document.querySelectorAll(".stage-table th")].filter((th) => th.getClientRects().length > 1 || th.scrollWidth > th.clientWidth + 1 || th.getBoundingClientRect().height > 40).map((th) => th.textContent) }))()`,
        );
        assert.ok(layout.head <= 120, `${viewport?.name}: a closed run is a row, not a ${layout.head} px block`);
        assert.deepEqual(layout.wrapped, [], `${viewport?.name}: stage table headers break mid-word`);
      }
    } finally {
      await browser.close();
    }
  });

  test("in a browser, at desktop and phone sizes, a run opens on its steps and its stage is approved in Review", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      for (const viewport of VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-360")) {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/demo/activity?tab=machine`, "document.querySelector('.rentals')");
        assert.match(
          await browser.evaluate<string>("document.querySelector('.rentals [role=alert]')?.textContent ?? ''"),
          /1 rented GPU is still running/,
        );
        assert.match(
          await browser.evaluate<string>("document.querySelector('.rentals')?.textContent ?? ''"),
          /outputs back: 2 files, 1\.5 kB, 1 retry/,
        );
        await browser.open(`${base}/p/demo/runs`, "document.querySelector('[data-run-asset]')");
        assert.equal(
          await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
          true,
          `${viewport.name}: the runs page scrolls sideways`,
        );
        await browser.openRunAsset("anvil");
        await browser.openRunAsset("crate");
        await browser.evaluate(`document.querySelector('[data-run="anvil|b1"] [data-action=toggle-run]').click()`);
        await browser.until(
          "[...document.querySelectorAll('.step')].some((s) => s.textContent.includes('outputs back: 2 files, 1.5 kB, 1 retry'))",
          `${viewport.name}: the shape step shows the outputs brought back from its pod`,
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
      await browser.open(`${base}/p/train/runs`, "document.querySelector('[data-run-asset]')");
      await browser.openRunAsset("style");
      await browser.evaluate(`document.querySelector('[data-run="style|t1"] [data-action=toggle-run]').click()`);
      await browser.until(
        "document.querySelector('.progress-block [role=progressbar]') && document.querySelector('.progress-block .series') && document.querySelector('.progress-block img')",
        "the training's progress bar, loss chart and checkpoint sample",
      );
      await browser.open(`${base}/p/demo/review?asset=crate`, "document.querySelector('.inbox-detail [data-step]')");
      const door = (tab: string) =>
        browser.evaluate<string>(`(() => {
          [...document.querySelectorAll('.inbox-detail [data-action="capability-door"]')].find((b) => b.textContent === ${JSON.stringify(tab)}).click();
          return document.querySelector('.inbox-detail .pf-doors pre').textContent;
        })()`);
      assert.match(await door("CLI"), /thurcast review approve crate r1 concept .*--project 'demo'/);
      assert.match(await door("API"), /POST \/p\/demo\/api\/stage-reviews/);
      assert.match(await door("File"), /_pipeline\/reviews\.json/);
      assert.deepEqual(
        await browser.evaluate<string[]>(
          `[...document.querySelectorAll('.inbox-detail .rv-decide [data-action^="step-"]')].map((b) => b.dataset.action)`,
        ),
        ["step-approve", "step-redo"],
        "Approve and Redo sit in their own decision row, as on the Review board",
      );
      await browser.evaluate(
        `document.querySelector('.inbox-detail [data-step="crate|r1|concept"] [data-action=step-approve]').click()`,
      );
      await browser.until(
        "!document.querySelector('[data-step=\"crate|r1|concept\"]')",
        "the approval to leave the list",
      );
      await browser.decisionWritten();
      const report = await steps();
      assert.equal(step(report, "crate", "concept.gate").state, "done");
      assert.equal(step(report, "crate", "shape").detail, "ready to run");
    } finally {
      await browser.close();
    }
  });

  test("gate 2 is refused without a kept seed", async () => {
    const response = await fetch(`${base}/p/gate2/api/stage-reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ asset: "scout", round: "r1", stage: "cutout", decision: "approved" }),
    });

    assert.equal(response.status, 409);
    assert.match(((await response.json()) as { error: string }).error, /names no kept seed/);
    assert.equal(step(await steps("gate2"), "scout", "cutout.gate").state, "queued");
  });

  test("in a browser, at desktop and phone sizes, gate 2 keeps the picked seed and queues batch B with it", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    const card = `[data-step="scout|r1|cutout"]`;
    try {
      for (const viewport of VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-360")) {
        await browser.viewport(viewport);
        await browser.open(
          `${base}/p/gate2/review?asset=scout&batch=a1&stage=cutout`,
          "document.querySelector('.inbox-detail')",
        );
        await browser.until(`document.querySelector('${card}')`, `${viewport.name}: the gate 2 card`);
        assert.deepEqual(
          await browser.evaluate<string[]>(
            `[...document.querySelectorAll('${card} input[name^=seed]')].map((i) => i.value)`,
          ),
          ["1", "2"],
          `${viewport.name}: one choice per HQ seed`,
        );
        assert.equal(
          await browser.evaluate<boolean>(`document.querySelector('${card} [data-action=step-approve]').disabled`),
          true,
          `${viewport.name}: Approve waits for a kept seed`,
        );
        assert.equal(
          await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
          true,
          `${viewport.name}: the gate 2 card scrolls sideways`,
        );
      }
      await browser.evaluate(`document.querySelector('${card} input[value="2"]').click()`);
      await browser.until(
        `!document.querySelector('${card} [data-action=step-approve]').disabled`,
        "Approve once seed 2 is picked",
      );
      await browser.evaluate(
        `(() => { const note = document.querySelector('${card} textarea'); note.value = "thin left arm"; note.dispatchEvent(new Event("input", { bubbles: true })); })()`,
      );
      await browser.evaluate(`document.querySelector('${card} [data-action=step-approve]').click()`);
      await browser.until(`!document.querySelector('${card}')`, "the approval to leave the list");
      await browser.decisionWritten();
      const gate = step(await steps("gate2"), "scout", "cutout.gate");
      assert.equal(gate.state, "done");
      assert.equal(gate.decisions.at(-1)?.comment, "kept seed 2: thin left arm");
      assert.ok(readQueue(gate2.store).some((entry) => entry.batch.name === "b-scout"));
    } finally {
      await browser.close();
    }
  });

  test("the winner step lists every shape try with its silhouette score and the automatic pick", async () => {
    const winner = step(await steps("tries"), "scout", "winner");

    assert.equal(winner.tries?.automatic, 2);
    assert.deepEqual(
      winner.tries?.tries.map((entry) => entry.try),
      [1, 2, 3],
    );
    assert.ok(winner.outputs.some((file) => file.name === "try-2-front.png" && file.media === "image"));
  });

  test("in a browser, at desktop and phone sizes, the owner sees the tries' scores and picks the one to texture", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    const card = `[data-step="scout|r1|winner"]`;
    try {
      for (const viewport of VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-360")) {
        await browser.viewport(viewport);
        await browser.open(
          `${base}/p/tries/review?asset=scout&batch=b-scout&stage=winner`,
          "document.querySelector('.inbox-detail')",
        );
        await browser.until(`document.querySelector('${card}')`, `${viewport.name}: the winner card`);
        assert.deepEqual(
          await browser.evaluate<string[]>(
            `[...document.querySelectorAll('${card} input[name^=try]')].map((i) => i.value + (i.checked ? " checked" : ""))`,
          ),
          ["1", "2 checked", "3"],
          `${viewport.name}: one choice per try, the best match picked`,
        );
        assert.match(
          await browser.evaluate<string>(
            `document.querySelector('${card} .try-choice:has(input[value="2"])').textContent`,
          ),
          /Try 2 · \d+ % match · automatic/,
          `${viewport.name}: the score and the automatic pick`,
        );
        assert.equal(
          await browser.evaluate<number>(`document.querySelectorAll('${card} .try-choice img').length`),
          3,
          `${viewport.name}: each try shows its silhouette`,
        );
        assert.equal(
          await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
          true,
          `${viewport.name}: the winner card scrolls sideways`,
        );
      }
      await browser.evaluate(`document.querySelector('${card} input[value="3"]').click()`);
      await browser.until(`document.querySelector('${card} input[value="3"]').checked`, "try 3 picked");
      await browser.evaluate(`document.querySelector('${card} [data-action=step-approve]').click()`);
      await browser.until(`!document.querySelector('${card}')`, "the approval to leave the list");
      await browser.decisionWritten();
      const gate = step(await steps("tries"), "scout", "winner.gate");
      assert.equal(gate.state, "done");
      assert.equal(gate.decisions.at(-1)?.comment, "picked try 3 over the automatic try 2");
      const texture = readQueue(shapeTries.store).find((entry) => entry.batch.name === "b-scout")?.batch.assets[0]
        ?.inputs?.["texture"];
      assert.ok(texture?.["shape/try-3.glb"], JSON.stringify(texture));
    } finally {
      await browser.close();
    }
  });

  test("a training run shows its progress while it runs, then its dataset, evaluation, verdict and adapter hash", async () => {
    let running: Step | undefined;
    for (let i = 0; i < 100 && running?.progress === undefined; i++) {
      running = step(await steps("train"), "style", "train");
      if (running.progress === undefined) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(running?.state, "running");
    assert.equal(running?.label, "Style training");
    assert.equal(running?.placement, "local");
    assert.deepEqual(
      { step: running?.progress?.step, total: running?.progress?.total, unit: running?.progress?.unit },
      { step: 300, total: 1000, unit: "step" },
    );
    assert.deepEqual(running?.progress?.series.loss?.at(-1), [300, 0.45]);
    assert.equal(running?.progress?.gpu_memory_mib, 7100);
    const [sample] = running?.progress?.samples ?? [];
    assert.equal(sample?.media, "image");
    const served = await fetch(base + (sample?.url ?? ""));
    assert.equal(served.status, 200);
    assert.match(await served.text(), /checkpoint sample/);
    assert.equal(step(await steps("train"), "style", "train.gate").label, "Owner verdict");

    writeFileSync(join(training.store, "..", "release-training"), "");
    assert.equal(await trainingRun.exited, 0);
    const done = step(await steps("train"), "style", "train");
    assert.equal(done.state, "done");
    assert.equal(done.progress, undefined);
    const adapter = done.outputs.find((f) => f.name === "adapter.safetensors");
    assert.match(adapter?.sha256 ?? "", /^[0-9a-f]{64}$/);
    const metrics = done.metrics as {
      dataset: { files: { held_out: boolean }[] };
      evaluation: Record<string, { baseline: number; candidate: number }>;
      verdict: string;
    };
    assert.deepEqual(
      metrics.dataset.files.map((f) => f.held_out),
      [false, true],
    );
    assert.equal(metrics.evaluation["held-out score"]?.candidate, 0.83);
    assert.equal(metrics.verdict, "better than the baseline");
  });

  test("rented GPUs show their state and cost against the ceiling, and a forgotten one is flagged", async () => {
    const spentBy = (at: number) => 0.9 + (0.9 * (3600 + (at - rentalsWrittenAt) / 1000)) / 3600;
    const asked = Date.now();
    const { rentals } = await steps();
    const replied = Date.now();
    assert.equal(rentals.ceiling, 50);
    const byName = Object.fromEntries(rentals.instances.map((i) => [i.name, i]));
    assert.equal(byName.done?.state, "deleted");
    assert.equal(byName.done?.forgotten, false);
    assert.ok(Math.abs((byName.done?.cost ?? 0) - 0.9) < 0.01);
    assert.equal(byName.left?.state, "running");
    assert.equal(byName.left?.forgotten, true, "its batch is not running, yet the instance is");
    assert.equal(byName.left?.gpu_type, "NVIDIA GeForce RTX 4090");
    assert.ok(
      rentals.spent >= spentBy(asked) - 0.001 && rentals.spent <= spentBy(replied) + 0.001,
      `spent ${rentals.spent}`,
    );
    const summary = (await (await fetch(`${base}/p/demo/api/summary`)).json()) as {
      counts: { forgottenRentals: number };
    };
    assert.equal(summary.counts.forgottenRentals, 2, "the forgotten pod and the record nobody can read");
    const shape = step(await steps(), "anvil", "shape");
    assert.equal(shape.rental?.name, "left", "a step names the pod its batch rented for it");
    assert.equal(shape.rental?.gpu_type, "NVIDIA GeForce RTX 4090");
  });

  test("in a browser, a forgotten rented GPU is flagged on the machine pulse and opens the tab that lists it", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as (typeof VIEWPORTS)[number]);
      await browser.open(`${base}/p/demo/assets`, "document.querySelector('#side .count')");
      const flag = `document.querySelector('#side .machine-pulse.is-hot')`;
      await browser.until(
        `${flag}?.getAttribute("aria-label").includes("2 rented GPU forgotten")`,
        "two forgotten GPUs on the pulse",
      );
      assert.equal(await browser.evaluate<string>(`${flag}.textContent.trim()`), "2 forgotten");
      await browser.viewport(VIEWPORTS.find((v) => v.name === "phone-360") as (typeof VIEWPORTS)[number]);
      const countShown = `(() => { const span = document.querySelector('.appbar > .machine-pulse span'); return span.getBoundingClientRect().width > 0 && span.textContent === "2 forgotten"; })()`;
      assert.ok(await browser.evaluate<boolean>(countShown), "the count shows on a phone");
      assert.ok(
        await browser.evaluate<boolean>(
          `(() => { document.querySelector('.appbar > .machine-pulse').classList.replace("is-hot", "is-down"); return ${countShown}; })()`,
        ),
        "the count shows on a phone while the runner reconnects",
      );
      await browser.evaluate(`document.querySelector('.appbar > .machine-pulse').click()`);
      await browser.until(`document.querySelector('main .rental.forgotten')`, "the forgotten GPU's row");
    } finally {
      await browser.close();
    }
  });

  test("a rented GPU and the step it ran show the outputs brought back from it", async () => {
    const { rentals } = await steps();
    const byName = Object.fromEntries(rentals.instances.map((i) => [i.name, i]));
    assert.deepEqual(byName.left?.transfers, { files: 2, bytes: 1500, retries: 1 });
    assert.deepEqual(byName.done?.transfers, { files: 0, bytes: 0, retries: 0 }, "a record from before transfers");
    assert.deepEqual(step(await steps(), "anvil", "shape").rental?.transfers, { files: 2, bytes: 1500, retries: 1 });
  });
});
