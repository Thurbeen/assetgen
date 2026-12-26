import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { readQueue, writeEntry } from "../../core/src/runner/queue.ts";
import { recordReview } from "../../core/src/runner/reviews.ts";
import { PROFILE } from "../../core/test-klein/support.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, cornersShown, findChromium, markedPng, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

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

const DESIGNS = ["design-1.png", "design-2.png", "design-3.png"];

const writeJson = (path: string, data: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const RENTALS_ON = { version: 2, rentals: { enabled: true, ceiling: 5 } };

const previewed = (world: World, asset: string, copies?: Record<string, string>) =>
  batch(
    world,
    `previews-${asset}`,
    [
      {
        id: asset,
        kind: "hero",
        brief: { prompt: `One ${asset}`, seed: 7 },
        params: copies ? { preview: { files: [], copies } } : {},
      },
    ],
    [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
  );

function drawnInThreeShapes(): Record<string, string> {
  const folder = tempDir("designs-drawn");
  return Object.fromEntries(
    DESIGNS.map((design, n) => {
      const file = join(folder, design);
      writeFileSync(file, markedPng(600 + 300 * n, 900 - 150 * n));
      return [design, file];
    }),
  );
}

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
  const { base, server } = await startDashboard(["--config", config]);
  return { base, server };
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
    headers: { "content-type": "application/json", origin: base },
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

  test("a pick of a design drawn again since it was shown is refused", async () => {
    const answer = await fetch(`${base}/p/demo/api/designs/pick`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ asset: "kettle", round: "r1", design: 2, seen: ["0123456789ab"] }),
    });
    assert.equal(answer.status, 409);
    assert.match(((await answer.json()) as { error: string }).error, /was drawn again since it was shown/);
  });

  test("a pick is recorded on its own, nothing is queued, and batch A shows as waiting for a rental", async () => {
    const queuedBefore = readQueue(world.store).map((entry) => entry.batch.name);
    const picked = await pickAt(base, "kettle", 2);
    assert.equal(picked.status, 200, await picked.clone().text());
    const { batch, waiting } = (await picked.json()) as { batch: null; waiting: string };
    assert.equal(batch, null);
    assert.match(waiting, /project demo names no batch A template: set its batch_a in the dashboard config/);
    assert.deepEqual(
      readQueue(world.store).map((entry) => entry.batch.name),
      queuedBefore,
    );
    const report = await workflowOf(base);
    assert.deepEqual(report.gates.find((gate) => gate.id === "preview")?.waiting, []);
    const kettle = report.assets.find((position) => position.asset === "kettle");
    assert.deepEqual([kettle?.lane, kettle?.status], [null, "waits-on-rental"]);
  });

  test("a picked design waits at no step that never followed the previews", async () => {
    addBatch(world, batch(world, "scarves-1", ["scarf"], [stage("knit")]));
    assert.equal(cli(world, "run").code, 0);
    const kettle = (await workflowOf(base)).assets.find((position) => position.asset === "kettle");
    assert.deepEqual([kettle?.lane, kettle?.status], [null, "waits-on-rental"]);
    const graph = (await (await fetch(`${base}/p/demo/api/workflow/graph`)).json()) as {
      nodes: { id: string; counts: { blocked: number } }[];
    };
    assert.equal(graph.nodes.find(({ id }) => id === "knit")?.counts.blocked, 0);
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
    assert.equal(((await picked.json()) as { batch: string }).batch, "a1-kettle");
    const kettle = (await workflowOf(base)).assets.find((position) => position.asset === "kettle");
    assert.deepEqual([kettle?.lane, kettle?.status], ["concept", "queued"]);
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
    return report.gates.find((gate) => gate.id === "preview")?.waiting.map((w) => w.asset);
  };
  const picksOf = (asset: string) =>
    readQueue(world.store).flatMap((entry) =>
      entry.batch.assets.flatMap((spec) =>
        spec.id === asset ? Object.values(spec.inputs?.concept ?? {}).map((pinned) => pinned.file) : [],
      ),
    );

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, previewed(world, "kettle")).code, 0);
    assert.equal(addBatch(world, previewed(world, "lamp", drawnInThreeShapes())).code, 0);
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
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ asset: "kettle", round: "r1", design }),
      });
    assert.equal((await pick(9)).status, 409);
    const picked = await pick(2);
    assert.equal(picked.status, 200);
    assert.equal(((await picked.json()) as { batch: string }).batch, "a1-kettle");
    assert.deepEqual(picksOf("kettle"), ["preview/r1/design-2.png"]);
    assert.deepEqual(await gateOne(), ["lamp"]);
  });

  const phone = VIEWPORTS.find((v) => v.name === "phone-390");
  test("the run at gate 1 shows each design with its own pick button, and a pick queues batch A", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      if (phone) await browser.viewport(phone);
      await browser.open(`${base}/p/demo/review?asset=lamp`, "document.querySelector('.inbox-detail')");
      const picks = `.inbox-detail [data-asset="lamp"] [data-action="step-pick"]`;
      await browser.until(`document.querySelectorAll('${picks}').length === 3`, "three pick buttons in Review");
      const seen = await browser.evaluate<{ designs: string[]; approveAll: number; wide: boolean }>(`(() => ({
        designs: [...document.querySelectorAll('${picks}')].map((b) => b.dataset.design),
        approveAll: document.querySelectorAll('.inbox-detail [data-asset="lamp"] [data-action="step-approve"]').length,
        wide: document.documentElement.scrollWidth > innerWidth,
      }))()`);
      assert.deepEqual(seen.designs, ["1", "2", "3"]);
      assert.equal(seen.approveAll, 0, "gate 1 picks one design, it does not approve them all");
      assert.match(
        await browser.evaluate<string>(`document.querySelector('.inbox-detail .pf-doors pre').textContent`),
        /thurcast gate pick lamp r1 DESIGN --seen VALUE --project 'demo'/,
      );
      assert.equal(seen.wide, false);
      const shown = await cornersShown(browser, `.inbox-detail [data-asset="lamp"] .design img`);
      assert.deepEqual(
        shown.map(({ missing }) => missing),
        [[], [], []],
        "every design shows its whole image",
      );
      await browser.evaluate(`document.querySelector('${picks}[data-design="3"]').click()`);
      await browser.confirm("the pick");
      for (let i = 0; picksOf("lamp").length === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(picksOf("lamp"), ["preview/r1/design-3.png"]);
    } finally {
      await browser.close();
    }
  });
});

describe("where Review goes after a pick that had no answer", {
  skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  const assets = ["fan", "kettle", "lamp", "mug"];
  let browser: Browser;
  let base: string;
  let server: ChildProcess;
  const holder = (asset: string) => `.inbox-detail [data-asset="${asset}"]`;
  const buttons = (asset: string) => `document.querySelector('${holder(asset)} [data-action="step-pick"]')`;
  const picksOf = async (asset: string) =>
    (
      (await (await fetch(`${base}/p/demo/api/steps`)).json()) as { assets: { id: string; picks?: object[] }[] }
    ).assets.find(({ id }) => id === asset)?.picks?.length ?? 0;
  const goTo = async (asset: string) => {
    await browser.evaluate(`document.querySelector('.rv-film [data-asset="${asset}"]').click()`);
    await browser.until(buttons(asset), `the designs of ${asset}`);
  };
  const pickOf = async (asset: string) => {
    await browser.evaluate(`${buttons(asset)}.click()`);
    await browser.confirm("the pick");
  };
  const openWith = async (asset: string, answer: string) => {
    await browser.open(`${base}/p/demo/review?asset=${asset}`, buttons(asset));
    await browser.evaluate(`{
      const real = window.fetch;
      window.picks = 0;
      window.fetch = (url, options) => {
        const send = () => real(url, options);
        if (options?.method !== "POST" || !String(url).endsWith("/api/designs/pick")) return send();
        window.picks += 1;
        return (${answer})(window.picks, send);
      };
    }`);
  };
  const again = (asset: string) => `document.querySelector('${holder(asset)} .unanswered button')`;

  before(async () => {
    const world = makeWorld();
    for (const asset of assets) assert.equal(addBatch(world, previewed(world, asset)).code, 0);
    cli(world, "run");
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));
    browser = await Browser.launch(findChromium() as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("a pick whose answer was lost is stored once when tried again, and the page moves on", async () => {
    await openWith("fan", "(n, send) => n > 1 ? send() : send().then(() => Promise.reject(new TypeError('offline')))");
    await pickOf("fan");
    await browser.until("document.querySelector('.toast.error button')", "the message");
    await browser.evaluate(`document.querySelector('${holder("fan")} textarea').focus()`);
    await browser.type("rounder blades");
    await browser.evaluate("document.querySelector('.toast.error button').click()");
    await browser.until(
      `!${buttons("fan")} && document.querySelector('.inbox-detail [data-action="step-pick"]')`,
      "the next designs",
    );
    assert.equal(await picksOf("fan"), 1);
    const told = await browser.evaluate<string>("document.querySelector('.toasts').textContent");
    assert.match(told, /note was not sent: “rounder blades”/);
  });

  test("the page does not move on to an image that was decided meanwhile", async () => {
    await openWith(
      "mug",
      `(n, send) => n === 1
        ? Promise.reject(new TypeError("offline"))
        : n === 2
          ? new Promise((resolve) => { window.answerSecond = () => resolve(send()); })
          : send()`,
    );
    await goTo("lamp");
    await pickOf("lamp");
    await browser.until(again("lamp"), "the words beside the designs");
    await goTo("mug");
    await pickOf("mug");
    await browser.until("window.answerSecond", "the second pick");
    await browser.evaluate("document.querySelector('.toast.error button').click()");
    for (let i = 0; (await picksOf("lamp")) === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
    await browser.until("!document.querySelector('.toast.error')", "the first answer");
    assert.equal(await browser.evaluate(`Boolean(${buttons("mug")})`), true, "the page stays where the person is");
    await browser.evaluate("window.answerSecond()");
    await browser.until(buttons("kettle"), "the only designs left");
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
      await browser.open(`${base}/p/demo/review?asset=vase`, "document.querySelector('.inbox-detail')");
      const buttons = `.inbox-detail [data-asset="vase"] [data-action="step-pick"]`;
      await browser.until(`document.querySelectorAll('${buttons}').length === 6`, "six pick buttons on vase's run");
      const seen = await browser.evaluate<{ picks: string[]; labels: string[] }>(`(() => ({
        picks: [...document.querySelectorAll('${buttons}')].map((b) => b.dataset.round + "/" + b.dataset.design),
        labels: [...document.querySelectorAll('.inbox-detail [data-design-round]')].map((l) => l.textContent.trim()),
      }))()`);
      assert.deepEqual(seen.picks, ["r1-2/1", "r1-2/2", "r1-2/3", "r1/1", "r1/2", "r1/3"]);
      assert.deepEqual(seen.labels, ["Round r1-2, the newest · 3 designs", "Round r1 · 3 designs"]);
      await browser.evaluate(`{
        const real = window.fetch;
        window.clicks = [];
        window.fetch = (url, options) => {
          if (options?.method !== "POST" || !String(url).endsWith("/api/designs/pick")) return real(url, options);
          window.clicks.push(options.headers["Decision-Id"]);
          return window.clicks.length > 1 ? real(url, options) : Promise.reject(new TypeError("offline"));
        };
      }`);
      await browser.evaluate(`document.querySelector('${buttons}[data-round="r1-2"][data-design="2"]').click()`);
      await browser.confirm("the pick");
      const again = "document.querySelector('.inbox-detail [data-asset=vase] .unanswered button')";
      await browser.until(again, "the words beside the designs");
      assert.equal(await browser.evaluate(`document.querySelectorAll('${buttons}:not(:disabled)').length`), 0);
      await browser.evaluate(`${again}.click()`);
      assert.equal(await browser.evaluate("window.clicks.length === 2 && new Set(window.clicks).size"), 1);
      for (let i = 0; pinnedOf("vase").length === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(pinnedOf("vase"), ["preview/r1-2/design-2.png"]);
    } finally {
      await browser.close();
    }
  });
});

type PastPick = { round: string; design: number; current: boolean; started: string[] };

const picksOf = async (base: string, asset: string) =>
  ((await (await fetch(`${base}/p/demo/api/steps`)).json()) as { assets: { id: string; picks?: PastPick[] }[] }).assets
    .find((entry) => entry.id === asset)
    ?.picks?.map(({ round, design, current }) => `${round}/${design}${current ? " current" : ""}`);

const pickIn = (base: string, asset: string, round: string, design: number, more: object = {}) =>
  fetch(`${base}/p/demo/api/designs/pick`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ asset, round, design, ...more }),
  });

describe("picking again at gate 1", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const pinnedOf = (asset: string) =>
    readQueue(world.store).flatMap((entry) =>
      entry.batch.assets.flatMap((spec) =>
        spec.id === asset ? Object.values(spec.inputs?.concept ?? {}).map((pin) => pin.file) : [],
      ),
    );
  const until = async (done: () => boolean) => {
    for (let i = 0; !done() && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
  };

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, previewed(world, "jug")).code, 0);
    cli(world, "run");
    recordReview(world.store, {
      asset: "jug",
      round: "r1",
      stage: "preview",
      decision: "redo",
      comment: "taller",
      by: "owner",
    });
    cli(world, "run");
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));
  });

  after(() => server?.kill());

  const phone = VIEWPORTS.find((v) => v.name === "phone-390");
  test("a pick of design 1, then of design 2 from another round, keeps both in the pick history, and design 1 can be restored", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      if (phone) await browser.viewport(phone);
      const run = `.run[data-run="jug|previews-jug"]`;
      const designIn = (scope: string, round: string, n: number) =>
        `${scope} .designs [data-action="step-pick"][data-round="${round}"][data-design="${n}"]`;
      await browser.open(`${base}/p/demo/review?asset=jug`, "document.querySelector('.inbox-detail')");
      await browser.until(`document.querySelector('${designIn(".inbox-detail", "r1", 1)}')`, "design 1 of round r1");
      const labels = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.inbox-detail [data-design-round]')].map((l) => l.textContent.trim())`,
      );
      assert.deepEqual(labels, ["Round r1-2, the newest · 3 designs", "Round r1 · 3 designs"]);

      await browser.evaluate(`document.querySelector('${designIn(".inbox-detail", "r1", 1)}').click()`);
      await browser.confirm("the pick");
      await until(() => pinnedOf("jug")[0] === "preview/r1/design-1.png");
      assert.deepEqual(pinnedOf("jug"), ["preview/r1/design-1.png"]);
      await browser.until(`!document.querySelector('.inbox-item[data-asset="jug"]')`, "jug leaves Review");

      await browser.open(`${base}/p/demo/runs`, "document.querySelector('[data-run-asset]')");
      await browser.openRunAsset("jug");
      await browser.evaluate(`document.querySelector('${run} .run-head').click()`);
      const design = (round: string, n: number) => designIn(run, round, n);
      await browser.until(`document.querySelector('${design("r1-2", 2)}')`, "the picks on the run");

      await browser.until(`!document.querySelector('${design("r1-2", 2)}')?.disabled`, "the picks are ready again");
      await browser.evaluate(`document.querySelector('${design("r1-2", 2)}').click()`);
      await browser.confirm("the pick");
      await until(() => pinnedOf("jug")[0] === "preview/r1-2/design-2.png");
      assert.deepEqual(pinnedOf("jug"), ["preview/r1-2/design-2.png"]);
      assert.deepEqual(await picksOf(base, "jug"), ["r1-2/2 current", "r1/1"]);

      const restore = `${run} [data-pick-history] [data-action="step-pick"][data-round="r1"][data-design="1"]`;
      await browser.until(`document.querySelector('${restore}')`, "a restore button for design 1 of round r1");
      const history = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('${run} [data-pick-history] li')].map((li) => li.dataset.pick)`,
      );
      assert.deepEqual(history, ["r1-2/2", "r1/1"]);
      await browser.evaluate(`document.querySelector('${restore}').click()`);
      await browser.confirm("the restore");
      await until(() => pinnedOf("jug")[0] === "preview/r1/design-1.png");
      assert.deepEqual(pinnedOf("jug"), ["preview/r1/design-1.png"]);
      assert.deepEqual(await picksOf(base, "jug"), ["r1/1 current", "r1-2/2", "r1/1"]);
    } finally {
      await browser.close();
    }
  });
  test("with rentals off, a pick from another round is refused while the batch A of an earlier pick waits in the queue", async () => {
    assert.equal((await pickIn(base, "jug", "r1", 1)).status, 200);
    writeJson(join(world.store, "_pipeline", "settings.json"), { version: 2 });
    const picked = await pickIn(base, "jug", "r1-2", 3);
    assert.equal(picked.status, 409);
    assert.match(((await picked.json()) as { error: string }).error, /a1-jug is queued with an earlier pick/);
    assert.deepEqual(pinnedOf("jug"), ["preview/r1/design-1.png"]);
  });
});

describe("picking again after the pick fed a later stage", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const manifestOf = () =>
    JSON.parse(readFileSync(join(world.store, "bowl", "manifest.json"), "utf8")) as {
      rounds: Record<string, { stages: Record<string, { outputs: Record<string, string> }> }>;
    };
  const conceptOf = () => manifestOf().rounds.r1?.stages.concept?.outputs;
  const startedOf = async () =>
    (
      (await (await fetch(`${base}/p/demo/api/steps`)).json()) as { assets: { id: string; picks?: PastPick[] }[] }
    ).assets
      .find((asset) => asset.id === "bowl")
      ?.picks?.map(({ round, design, started }) => `${round}/${design}: ${started.join(",")}`);
  const queued = () => readQueue(world.store).map((entry) => `${entry.batch.name} ${entry.batch.assets[0]?.id}`);

  before(async () => {
    world = makeWorld();
    const brief = { prompt: "One bowl", seed: 7 };
    assert.equal(
      addBatch(
        world,
        batch(
          world,
          "previews-bowl",
          [{ id: "bowl", kind: "hero", brief, params: {} }],
          [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
        ),
      ).code,
      0,
    );
    cli(world, "run");
    ({ base, server } = await serve(world));
    assert.equal((await pickIn(base, "bowl", "r1", 1)).status, 200);
    const design1 = manifestOf().rounds.r1?.stages.preview?.outputs["preview/r1/design-1.png"] as string;
    const pinnedToDesign1 = {
      id: "bowl",
      kind: "hero",
      params: {},
      inputs: { concept: { "preview/design-1.png": { file: "preview/r1/design-1.png", sha256: design1 } } },
      approved: [{ stage: "preview", round: "r1" }],
    };
    assert.equal(
      addBatch(
        world,
        batch(world, "a1-bowl", [pinnedToDesign1], [stage("concept", { params: { files: ["seed-1.png"] } })]),
      ).code,
      0,
    );
    cli(world, "run");
  });

  after(() => server?.kill());

  const phone = VIEWPORTS.find((v) => v.name === "phone-390");
  test("the run warns that the current pick already started a later stage, and offers no redo once picked", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      if (phone) await browser.viewport(phone);
      const run = `.run[data-run="bowl|previews-bowl"]`;
      await browser.open(`${base}/p/demo/runs`, "document.querySelector('[data-run-asset]')");
      await browser.openRunAsset("bowl");
      await browser.evaluate(`document.querySelector('${run} .run-head').click()`);
      await browser.until(`document.querySelector('${run} [data-pick-warning]')`, "the warning on the current pick");
      const seen = await browser.evaluate<{ warning: string; redo: number }>(`(() => ({
        warning: document.querySelector('${run} [data-pick-warning]').textContent,
        redo: document.querySelectorAll('${run} [data-action="step-redo"]').length,
      }))()`);
      assert.match(seen.warning, /Design 1 of round r1 already started concept/);
      assert.match(seen.warning, /keeps its outputs/);
      assert.equal(seen.redo, 0, "a picked preview is not sent back for a redo");
    } finally {
      await browser.close();
    }
  });

  test("the pick says which later stage it started, and replacing it needs replace and keeps that stage's outputs", async () => {
    const outputs = conceptOf();
    assert.ok(outputs && Object.keys(outputs).length, "concept ran from design 1");
    assert.deepEqual(await startedOf(), ["r1/1: concept"]);

    const refused = await pickIn(base, "bowl", "r1", 2);
    assert.equal(refused.status, 409);
    assert.match(
      ((await refused.json()) as { error: string }).error,
      /design 1 of round r1 is the pick of bowl and already started concept/,
    );
    assert.deepEqual(await picksOf(base, "bowl"), ["r1/1 current"]);

    const replaced = await pickIn(base, "bowl", "r1", 2, { replace: true });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    assert.deepEqual(await startedOf(), ["r1/2: ", "r1/1: concept"]);
    assert.deepEqual(conceptOf(), outputs, "the concept drawn from design 1 is kept");
  });

  test("a new pick stops the batch A that started a later stage and keeps it, never takes another asset's batch, and replaces its own unstarted one", async () => {
    server.kill();
    assert.equal(addBatch(world, batch(world, "a1-bowl-2", ["cup"], [stage("concept")])).code, 0);
    for (const entry of readQueue(world.store))
      if (entry.batch.name === "a1-bowl") writeEntry(world.store, { ...entry, state: "waiting" });
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));

    const third = await pickIn(base, "bowl", "r1", 3);
    assert.equal(third.status, 200, await third.clone().text());
    assert.equal(((await third.json()) as { batch: string }).batch, "a1-bowl-3");
    const second = await pickIn(base, "bowl", "r1", 2);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(((await second.json()) as { batch: string }).batch, "a1-bowl-3");
    assert.deepEqual(queued(), ["previews-bowl bowl", "a1-bowl bowl", "a1-bowl-2 cup", "a1-bowl-3 bowl"]);
    const superseded = readQueue(world.store).find((entry) => entry.batch.name === "a1-bowl");
    assert.equal(superseded?.state, "stopped");
    assert.match(superseded?.stop?.reason ?? "", /replaced by the pick of design 3 of round r1/);
    assert.ok(conceptOf(), "the concept drawn from design 1 is kept");
  });

  test("with rentals off, a batch A stopped by a later pick does not block another pick", async () => {
    for (const entry of readQueue(world.store))
      if (entry.batch.name === "a1-bowl-3") writeEntry(world.store, { ...entry, state: "done" });
    writeJson(join(world.store, "_pipeline", "settings.json"), { version: 2 });
    const picked = await pickIn(base, "bowl", "r1", 1, { replace: true });
    assert.equal(picked.status, 200, await picked.clone().text());
    assert.deepEqual(await picked.json(), { batch: null, waiting: "batch A waits for a rental" });
  });
});

describe("an estimate before every run, and the agent cap", () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  const queuedFor = (asset: string) =>
    readQueue(world.store)
      .filter((entry) => entry.batch.name.startsWith("a1-"))
      .flatMap((entry) => entry.batch.assets.map((spec) => spec.id))
      .includes(asset);

  before(async () => {
    world = makeWorld();
    for (const asset of ["kettle", "lamp", "stool"]) assert.equal(addBatch(world, previewed(world, asset)).code, 0);
    cli(world, "run");
    writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
    ({ base, server } = await serve(world, { batch_a: BATCH_A }));
  });

  after(() => server?.kill());

  test("an agent's pick that would rent is queued with the estimate and a warning that names the cap; a person's has no warning", async () => {
    const ask = (headers: Record<string, string>) =>
      fetch(`${base}/p/demo/api/designs/pick`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ asset: "kettle", round: "r1", design: 1 }),
      });
    const inATask = await ask({ "x-thurcast-task": "kettle-builder" });
    assert.equal(inATask.status, 409);
    assert.match(((await inATask.json()) as { error: string }).error, /--session NAME and --words/);
    assert.equal(queuedFor("kettle"), false);
    const agent = await ask({});
    assert.equal(agent.status, 200);
    const { warning, estimate } = (await agent.json()) as { warning: string; estimate: { runsOn: string } };
    assert.match(
      warning,
      /would be refused at the start: .*no cost history yet to hold under the agent cap of \$0\.00/,
    );
    assert.match(warning, /a person can start it on the page/);
    assert.equal(estimate.runsOn, "rented");
    assert.equal(queuedFor("kettle"), true);

    const outside = await fetch(`${base}/p/demo/api/designs/pick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asset: "kettle", round: "r1", design: 1 }),
    });
    assert.match(
      ((await outside.json()) as { warning: string }).warning,
      /agent cap/,
      "a caller that is not the dashboard page and names no Task counts as an agent",
    );

    const person = await pickAt(base, "lamp", 1);
    assert.equal(person.status, 200, await person.clone().text());
    assert.equal(((await person.json()) as { warning?: string }).warning, undefined);
    assert.equal(queuedFor("lamp"), true);
  });

  test("the estimate of a pick and of a redo comes from the store's history", async () => {
    const pick = (await (await fetch(`${base}/p/demo/api/estimate?asset=stool&round=r1&design=2`)).json()) as {
      runsOn: string;
      seconds: number | null;
      cost: number | null;
    };
    assert.deepEqual([pick.runsOn, pick.seconds, pick.cost], ["rented", null, null]);
    const redo = (await (await fetch(`${base}/p/demo/api/estimate?asset=stool&stage=preview`)).json()) as {
      runsOn: string;
      seconds: number | null;
      cost: number | null;
      stages: { history: number }[];
    };
    assert.equal(redo.runsOn, "local");
    assert.equal(redo.cost, 0);
    assert.ok(typeof redo.seconds === "number" && redo.seconds >= 0, "the previews that ran give a duration");
    assert.equal(redo.stages[0]?.history, 3);
  });

  test("a pick asks first with its estimate, and nothing is queued before the confirm", {
    skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.open(`${base}/p/demo/review?asset=stool`, "document.querySelector('.inbox-detail')");
      const pick = `.inbox-detail [data-asset="stool"] [data-action="step-pick"][data-design="2"]`;
      await browser.until(`document.querySelector('${pick}')`, "stool's pick buttons");
      await browser.evaluate(`document.querySelector('${pick}').click()`);
      await browser.until(`document.querySelector('dialog[open] [data-estimate]')`, "the confirm dialog's estimate");
      const asked = await browser.evaluate<string>(
        `document.querySelector('dialog[open] [data-estimate]').textContent`,
      );
      assert.match(asked, /rented GPU/);
      assert.match(asked, /no history yet/);
      assert.equal(queuedFor("stool"), false, "nothing is queued before the confirm");
      await browser.evaluate(`document.querySelector('dialog[open] button[value="ok"]').click()`);
      for (let i = 0; !queuedFor("stool") && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(queuedFor("stool"), true);
    } finally {
      await browser.close();
    }
  });
});

test("a pick queues its own batch A and leaves the queued new version of the asset alone", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, previewed(world, "jug")).code, 0);
  cli(world, "run");
  const asset = { id: "jug", kind: "hero", params: {}, approved: [{ stage: "preview", round: "r1" }] };
  const newVersion = batch(world, "regenerate-1", [asset], [stage("concept")], {
    round: "regenerate-1",
    regenerates: { comment: "too dark", from: { jug: 1 } },
  });
  assert.equal(addBatch(world, newVersion).code, 0);
  writeJson(join(world.store, "_pipeline", "settings.json"), RENTALS_ON);
  const { base, server } = await serve(world, { batch_a: BATCH_A });
  try {
    const picked = await pickAt(base, "jug", 2);
    assert.equal(picked.status, 200, await picked.clone().text());
    assert.equal(((await picked.json()) as { batch: string }).batch, "a1-jug");
    const kept = readQueue(world.store).find((entry) => entry.batch.name === "regenerate-1");
    assert.deepEqual(kept?.batch, newVersion);
  } finally {
    server.kill();
  }
});
