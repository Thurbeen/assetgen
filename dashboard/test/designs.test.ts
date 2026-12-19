import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { readQueue, writeEntry } from "../../core/src/runner/queue.ts";
import { recordReview } from "../../core/src/runner/reviews.ts";
import { PROFILE } from "../../core/test-klein/support.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, cornersShown, findChromium, markedPng, VIEWPORTS } from "./browser.ts";

const BATCH_A = {
  name: "a1",
  project: "Fixture",
  rental: {
    image: "example/klein:1",
    gpu_type: "NVIDIA GeForce RTX 4090",
    port: 8188,
    startup_seconds: 60,
    seconds_per_job: 30,
  },
};

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");
const DESIGNS = ["design-1.png", "design-2.png", "design-3.png"];

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const RENTALS_ON = { version: 2, rentals: { enabled: true, ceiling: 5 } };

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

const previewed = (world: World, asset: string) =>
  batch(
    world,
    `previews-${asset}`,
    [{ id: asset, kind: "hero", brief: { prompt: `One ${asset}`, seed: 7 }, params: {} }],
    [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
  );

async function serve(world: World, templates: { batch_a?: unknown } = {}) {
  const folder = tempDir("dashboard-designs");
  const project = join(folder, "project.json");
  writeJson(project, PROFILE);
  const batchA = templates.batch_a ? join(folder, "batch-a.json") : undefined;
  if (batchA) writeJson(batchA, templates.batch_a);
  const config = join(folder, "dashboard.json");
  writeJson(config, {
    projects: [{ id: "demo", store: world.store, project_config: project, ...(batchA ? { batch_a: batchA } : {}) }],
  });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], {
    stdio: process.env.DASHBOARD_TEST_LOG ? "inherit" : "ignore",
  });
  for (let i = 0; ; i++) {
    try {
      await fetch(`${base}/api/projects`);
      return { base, server };
    } catch {
      if (i === 100) throw new Error("the dashboard never answered");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

type Position = { asset: string; lane: string | null; status: string; gate?: string };

const workflowOf = async (base: string) =>
  (await (await fetch(`${base}/p/demo/api/workflow`)).json()) as {
    gates: { id: string; waiting: Position[] }[];
    assets: Position[];
  };

const pickAt = (base: string, asset: string, design: number) =>
  fetch(`${base}/p/demo/api/designs/pick`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ asset, round: "r1", design }),
  });

describe("gate 1 with no rental to run batch A", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, previewed(world, "kettle")).code, 0);
    cli(world, "run");
    ({ base, server } = await serve(world));
  });

  after(() => server?.kill());

  test("a pick is recorded on its own, nothing is queued, and batch A shows as waiting for a rental", async () => {
    const queuedBefore = readQueue(world.store).map((entry) => entry.batch.name);
    const picked = await pickAt(base, "kettle", 2);
    assert.equal(picked.status, 200, await picked.clone().text());
    assert.deepEqual(await picked.json(), { batch: null, waiting: "batch A waits for a rental" });
    assert.deepEqual(
      readQueue(world.store).map((entry) => entry.batch.name),
      queuedBefore,
    );
    const report = await workflowOf(base);
    assert.deepEqual(report.gates.find((gate) => gate.id === "gate-1")?.waiting, []);
    const kettle = report.assets.find((position) => position.asset === "kettle");
    assert.deepEqual([kettle?.lane, kettle?.status], ["batch-a", "waits-on-rental"]);
  });

  test("with a template but rentals off, a pick still queues nothing", async () => {
    server.kill();
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));
    const queuedBefore = readQueue(world.store).map((entry) => entry.batch.name);
    const picked = await pickAt(base, "kettle", 3);
    assert.equal(picked.status, 200, await picked.clone().text());
    assert.equal(((await picked.json()) as { batch: unknown }).batch, null);
    assert.deepEqual(
      readQueue(world.store).map((entry) => entry.batch.name),
      queuedBefore,
    );
    const kettle = (await workflowOf(base)).assets.find((position) => position.asset === "kettle");
    assert.equal(kettle?.status, "waits-on-rental");
  });

  test("once rentals are allowed, picking again queues batch A", async () => {
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    const picked = await pickAt(base, "kettle", 3);
    assert.equal(picked.status, 200, await picked.clone().text());
    assert.deepEqual(await picked.json(), { batch: "a1-kettle" });
    const kettle = (await workflowOf(base)).assets.find((position) => position.asset === "kettle");
    assert.deepEqual([kettle?.lane, kettle?.status], ["batch-a", "queued"]);
  });

  test("with rentals off again, a new pick is refused while an earlier batch A is still in the queue, even after a runner pass", async () => {
    writeJson(join(world.store, "_pipeline", "settings.json"), { version: 2 });
    const pinned = () =>
      readQueue(world.store).flatMap((entry) =>
        entry.batch.assets.flatMap((spec) => Object.values(spec.inputs?.concept ?? {}).map((pin) => pin.file)),
      );
    assert.deepEqual(pinned(), ["preview/r1/design-3.png"]);
    for (const entry of readQueue(world.store))
      if (entry.batch.name === "a1-kettle") writeEntry(world.store, { ...entry, state: "waiting" });
    const picked = await pickAt(base, "kettle", 1);
    assert.equal(picked.status, 409);
    assert.match(((await picked.json()) as { error: string }).error, /a1-kettle is queued with an earlier pick/);
    assert.deepEqual(pinned(), ["preview/r1/design-3.png"]);
  });
});

describe("gate 1 on the dashboard", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const gateOne = async () => {
    const report = (await (await fetch(`${base}/p/demo/api/workflow`)).json()) as {
      gates: { id: string; waiting: { asset: string }[] }[];
    };
    return report.gates.find((gate) => gate.id === "gate-1")?.waiting.map((w) => w.asset);
  };
  const picksOf = (asset: string) =>
    readQueue(world.store).flatMap((entry) =>
      entry.batch.assets.flatMap((spec) =>
        spec.id === asset ? Object.values(spec.inputs?.concept ?? {}).map((pinned) => pinned.file) : [],
      ),
    );

  before(async () => {
    world = makeWorld();
    for (const asset of ["kettle", "lamp"]) assert.equal(addBatch(world, previewed(world, asset)).code, 0);
    cli(world, "run");
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));
  });

  after(() => server?.kill());

  test("picking a design through the API closes gate 1 and queues batch A; a design never drawn is refused", async () => {
    assert.deepEqual(await gateOne(), ["kettle", "lamp"]);
    const pick = (design: number) =>
      fetch(`${base}/p/demo/api/designs/pick`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asset: "kettle", round: "r1", design }),
      });
    assert.equal((await pick(9)).status, 409);
    const picked = await pick(2);
    assert.equal(picked.status, 200);
    assert.deepEqual(await picked.json(), { batch: "a1-kettle" });
    assert.deepEqual(picksOf("kettle"), ["preview/r1/design-2.png"]);
    assert.deepEqual(await gateOne(), ["lamp"]);
  });

  const phone = VIEWPORTS.find((v) => v.name === "phone-390");
  test("the run at gate 1 shows each design with its own pick button, and a pick queues batch A", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      for (const [n, design] of DESIGNS.entries())
        writeFileSync(join(world.store, "lamp", "preview", "r1", design), markedPng(600 + 300 * n, 900 - 150 * n));
      if (phone) await browser.viewport(phone);
      await browser.open(`${base}/p/demo/workflow`, `document.querySelector('[data-node="gate-1"]')`);
      await browser.evaluate(
        `document.querySelector('[data-node="gate-1"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
      );
      const picks = `.graph-panel [data-asset="lamp"] [data-action="step-pick"]`;
      await browser.until(`document.querySelectorAll('${picks}').length === 3`, "three pick buttons in gate 1's panel");
      const seen = await browser.evaluate<{ designs: string[]; approveAll: number; wide: boolean }>(`(() => ({
        designs: [...document.querySelectorAll('${picks}')].map((b) => b.dataset.design),
        approveAll: document.querySelectorAll('.graph-panel [data-asset="lamp"] [data-action="step-approve"]').length,
        wide: document.documentElement.scrollWidth > innerWidth,
      }))()`);
      assert.deepEqual(seen.designs, ["1", "2", "3"]);
      assert.equal(seen.approveAll, 0, "gate 1 picks one design, it does not approve them all");
      assert.equal(seen.wide, false);
      const shown = await cornersShown(browser, `.graph-panel [data-asset="lamp"] .design img`);
      assert.deepEqual(
        shown.map(({ missing }) => missing),
        [[], [], []],
        "every design shows its whole image",
      );
      await browser.evaluate(`document.querySelector('${picks}[data-design="3"]').click()`);
      for (let i = 0; picksOf("lamp").length === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(picksOf("lamp"), ["preview/r1/design-3.png"]);
    } finally {
      await browser.close();
    }
  });
});

describe("gate 1 after the designs were drawn again", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const pinnedOf = (asset: string) =>
    readQueue(world.store).flatMap((entry) =>
      entry.batch.assets.flatMap((spec) =>
        spec.id === asset ? Object.values(spec.inputs?.concept ?? {}).map((pin) => pin.file) : [],
      ),
    );

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, previewed(world, "vase")).code, 0);
    cli(world, "run");
    recordReview(world.store, {
      asset: "vase",
      round: "r1",
      stage: "preview",
      decision: "redo",
      comment: "rounder",
      by: "owner",
    });
    cli(world, "run");
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));
  });

  after(() => server?.kill());

  test("the steps report offers every round's designs, newest round first", async () => {
    const report = (await (await fetch(`${base}/p/demo/api/steps`)).json()) as {
      assets: { id: string; previews?: { round: string; designs: { path: string; url: string }[] }[] }[];
    };
    const vase = report.assets.find((asset) => asset.id === "vase");
    assert.deepEqual(
      vase?.previews?.map(({ round, designs }) => [round, designs.map((design) => design.path.split("/").at(-1))]),
      [
        ["r1-2", DESIGNS],
        ["r1", DESIGNS],
      ],
    );
    assert.ok(vase?.previews?.every(({ designs }) => designs.every((design) => design.url)));
  });

  const phone = VIEWPORTS.find((v) => v.name === "phone-390");
  test("the run at gate 1 labels each round, and a pick from the redrawn round is stored", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      if (phone) await browser.viewport(phone);
      await browser.open(`${base}/p/demo/workflow`, `document.querySelector('[data-node="gate-1"]')`);
      await browser.evaluate(
        `document.querySelector('[data-node="gate-1"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
      );
      const vase = `.graph-panel li[data-asset="vase"] a.lane-asset`;
      await browser.until(`document.querySelector('${vase}')`, "vase in gate 1's panel");
      await browser.evaluate(`document.querySelector('${vase}').click()`);
      const buttons = `.run[data-run="vase|previews-vase"] [data-action="step-pick"]`;
      await browser.until(`document.querySelectorAll('${buttons}').length === 6`, "six pick buttons on vase's run");
      const seen = await browser.evaluate<{ picks: string[]; labels: string[] }>(`(() => ({
        picks: [...document.querySelectorAll('${buttons}')].map((b) => b.dataset.round + "/" + b.dataset.design),
        labels: [...document.querySelectorAll('.run[data-run="vase|previews-vase"] [data-design-round]')].map((l) => l.textContent.trim()),
      }))()`);
      assert.deepEqual(seen.picks, ["r1-2/1", "r1-2/2", "r1-2/3", "r1/1", "r1/2", "r1/3"]);
      assert.deepEqual(seen.labels, ["Round r1-2, the newest", "Round r1"]);
      await browser.evaluate(`document.querySelector('${buttons}[data-round="r1-2"][data-design="2"]').click()`);
      for (let i = 0; pinnedOf("vase").length === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(pinnedOf("vase"), ["preview/r1-2/design-2.png"]);
    } finally {
      await browser.close();
    }
  });
});
