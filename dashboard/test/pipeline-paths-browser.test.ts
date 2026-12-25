import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  cliStart,
  fakeWorker,
  makeWorld,
  stage,
  started,
  tempDir,
  until,
  type World,
} from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { fileOf, thurcast } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

type Shown = {
  tiles: Record<string, string>;
  badge: string;
  paths: {
    label: string;
    approval: boolean;
    cost: string;
    steps: { name: string; chips: string[]; why: string }[];
    batches: { name: string; where: string; standing: string; jobs: string; cost: string; bar: string }[];
  }[];
  page: string;
  wide: boolean;
};

const SHOWN = `(() => {
  const text = (scope, selector) => scope.querySelector(selector)?.textContent.trim().replace(/\\s+/g, " ") ?? "";
  return {
    tiles: Object.fromEntries([...document.querySelectorAll('[data-tile]')].map((t) => [t.dataset.tile, t.innerText.replace(/\\s+/g, " ").trim()])),
    badge: document.querySelector('#side a[href$="/review"] .count')?.textContent ?? "",
    paths: [...document.querySelectorAll('[data-path]')].map((path) => ({
      label: text(path, 'h2'),
      approval: /no approval asked/.test(path.textContent),
      cost: text(path, '.path-sum'),
      steps: [...path.querySelectorAll('[data-step-name]')].map((step) => ({
        name: step.dataset.stepName,
        chips: [...step.querySelectorAll('.state-chip')].map((chip) => chip.textContent.trim()),
        why: text(step, '.path-step-why'),
      })),
      batches: [...path.querySelectorAll('[data-path-batch]')].map((row) => ({
        name: row.dataset.pathBatch,
        where: text(row, '.path-batch-where'),
        standing: text(row, '.batch-standing'),
        jobs: text(row, '.path-batch-jobs'),
        cost: text(row, '.path-batch-cost'),
        bar: row.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') ?? "",
      })),
    })),
    page: document.querySelector('main').innerText,
    wide: document.documentElement.scrollWidth > innerWidth,
  };
})()`;

const NAMES = `[...document.querySelectorAll('[data-path-batch]')].map((row) => row.dataset.pathBatch).sort()`;
const press = (selector: string) => `document.querySelector('${selector}').click()`;

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

function machineOf(world: World, name: string) {
  writeJson(join(world.store, "_pipeline", "rentals", "instances", "machine-a.json"), {
    version: 2,
    name: "machine-a",
    provider: "runpod",
    id: "pod-a",
    batch: name,
    round: "r1",
    worker: "fake",
    gpu_type: "NVIDIA A40",
    gpu_count: 1,
    price_per_hour: 6,
    projected_seconds: 600,
    created_at: "2026-01-02T10:00:00.000Z",
    running_at: "2026-01-02T10:00:00.000Z",
    deleted_at: "2026-01-02T11:00:00.000Z",
    started_by: { kind: "person", who: "Robin" },
    jobs: [],
    sampled: [],
    stages: ["weave"],
  });
}

describe("the Pipeline page is drawn from the batches", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  let runner: ReturnType<typeof cliStart>;
  let release: string;

  const add = (spec: Parameters<typeof addBatch>[1]) => assert.equal(addBatch(world, spec).code, 0);

  before(async () => {
    world = makeWorld();
    const drawn = { params: { files: ["a.png"] } };
    add(batch(world, "mugs-1", ["blue-mug", "red-mug"], [stage("glaze", { gate: "owner", ...drawn })]));
    add(
      batch(
        world,
        "boxes-1",
        ["crate", { id: "chest", kind: "prop", params: { fold: { fail: "the mesh has a hole" } } }],
        [stage("fold"), stage("crease", { needs: ["fold"] })],
      ),
    );
    add(batch(world, "rugs-1", ["mat"], [stage("weave")]));
    assert.notEqual(cli(world, "run").code, null);
    release = join(tempDir("paths-release"), "go");
    add(batch(world, "scarves-1", ["scarf"], [stage("knit", { params: { hold_until_file: release } })]));
    runner = cliStart(world, "run");
    await until(() => started(world).includes("scarf/knit"), "the knitting to start");
    add(batch(world, "lamps-1", ["lamp"], [stage("solder")]));
    const rentable = {
      ...fakeWorker(world),
      rental: { image: "example/fake:1", gpu_type: "NVIDIA A40", port: 8188, startup_seconds: 60, seconds_per_job: 30 },
    };
    writeJson(join(world.store, "_pipeline", "settings.json"), {
      version: 2,
      rentals: { enabled: true, ceiling: 20, baseUrl: "http://127.0.0.1:9" },
    });
    const rented = batch(world, "rugs-2", ["runner-rug"], [stage("weave", { placement: "rented" })], {
      workers: { fake: rentable },
    });
    const redone = makeWorld();
    const fold = (fail?: string) => [{ id: "crate", kind: "prop", params: { fold: fail ? { fail } : {} } }];
    const queue = (spec: Parameters<typeof addBatch>[1]) => assert.equal(addBatch(redone, spec).code, 0);
    queue(batch(redone, "old-boxes", fold("the mesh has a hole"), [stage("fold")]));
    queue(
      batch(
        redone,
        "drawn-mugs",
        ["mug"],
        [stage("glaze", { gate: "owner", ...drawn }), stage("fire", { needs: ["glaze"] })],
      ),
    );
    cli(redone, "run");
    queue(batch(redone, "new-boxes", fold(), [stage("fold")], { round: "r2" }));
    cli(redone, "run");
    const stopped = cli(redone, "stop", "--batch", "drawn-mugs", "--reason", "the glaze is wrong");
    assert.equal(stopped.code, 0, stopped.stderr);
    const config = join(tempDir("dashboard-paths"), "dashboard.json");
    const bare = makeWorld();
    writeJson(config, {
      projects: [
        { id: "demo", name: "Demo", store: world.store },
        { id: "bare", name: "Bare", store: bare.store },
        { id: "redone", name: "Redone", store: redone.store },
      ],
    });
    const held = thurcast(
      { world, config },
      "batch",
      "add",
      fileOf("rugs-2.json", rented),
      "--hold",
      "--project",
      "demo",
    );
    assert.equal(held.code, 0, held.stderr);
    machineOf(world, "rugs-2");
    ({ server, base } = await startDashboard(["--config", config]));
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    if (release) writeFileSync(release, "");
    await runner?.exited;
  });

  const REASONS = "document.querySelector('.path-step-why:not(:empty)')";
  const open = async (ready = REASONS) => {
    await browser.open(`${base}/p/demo/pipeline`, ready);
    return browser.evaluate<Shown>(SHOWN);
  };

  for (const viewport of VIEWPORTS)
    test(`the tiles and the paths say what the store holds (${viewport.name})`, async () => {
      await browser.viewport(viewport);
      const { tiles, badge, paths, page, wide } = await open();
      assert.match(tiles.running ?? "", /^Running now 1 job this machine/);
      assert.match(tiles.waiting ?? "", /^Waiting for you 2/);
      assert.equal(badge, "2");
      assert.match(tiles.failed ?? "", /^Failed 1/);
      assert.match(tiles.next ?? "", /^Next mugs-1 waiting for you/);
      assert.match(tiles.cost ?? "", /^Cost \$6\.00 of \$20\.00/);

      const pathWith = (name: string) => paths.find(({ batches }) => batches.some((each) => each.name === name));
      const boxes = pathWith("boxes-1");
      assert.deepEqual(boxes?.steps, [
        { name: "fold", chips: ["1 failed", "1 done"], why: "" },
        { name: "crease", chips: ["1 blocked", "1 done"], why: "fold is not produced yet" },
      ]);
      assert.deepEqual(
        boxes?.batches.map(({ standing, jobs, bar }) => [standing, jobs, bar]),
        [["failed", "2 of 4 jobs done, 1 failed", "2"]],
      );
      assert.equal(boxes?.approval, true);
      assert.equal(pathWith("mugs-1")?.approval, false);
      assert.deepEqual(
        pathWith("rugs-1")?.batches.map(({ name, where, standing, cost }) => [name, where, standing, cost]),
        [
          ["rugs-1", "this machine", "done", ""],
          ["rugs-2", "rented GPU", "on hold", "$6.00"],
        ],
      );
      assert.match(pathWith("rugs-1")?.cost ?? "", /2 batches · 2 jobs · \$6\.00/);
      assert.equal(paths.flatMap(({ batches }) => batches).length >= 6, true);
      assert.match(page, /the mesh has a hole/);
      assert.doesNotMatch(page, /outside the pipeline|planned/i);
      assert.equal(wide, false);
      if (viewport.name.startsWith("phone-")) {
        const perRow = await browser.evaluate<number>(
          `(() => { const tops = [...document.querySelectorAll('[data-tile]')].map((t) => Math.round(t.getBoundingClientRect().top)); return tops.filter((top) => top === tops[0]).length; })()`,
        );
        assert.equal(perRow, 2);
      }
    });

  test("a tile keeps the batches it counts, and a second click shows them all again", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await open();
    const all = await browser.evaluate<string[]>(NAMES);
    for (const [tile, kept] of [
      ["running", ["scarves-1"]],
      ["failed", ["boxes-1"]],
      ["next", ["mugs-1"]],
      ["cost", ["rugs-2"]],
    ] as const) {
      await browser.evaluate(press(`button[data-tile="${tile}"]`));
      assert.deepEqual(await browser.evaluate<string[]>(NAMES), kept, tile);
      assert.equal(
        await browser.evaluate(`document.querySelector('button[data-tile="${tile}"]').getAttribute('aria-pressed')`),
        "true",
      );
      await browser.evaluate(press(`button[data-tile="${tile}"]`));
      assert.deepEqual(await browser.evaluate<string[]>(NAMES), all, tile);
    }
    assert.equal(
      await browser.evaluate(`document.querySelector('a[data-tile="waiting"]').getAttribute('href')`),
      "/p/demo/review",
    );
  });

  test("a click on a batch opens its details in place, with its command and its run on Activity", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await open();
    await browser.evaluate(press('[data-path-batch="rugs-2"] [data-action="path-batch"]'));
    const details = await browser.evaluate<{ text: string; command: string; run: string }>(`(() => {
      const details = document.querySelector('[data-path-batch="rugs-2"] .path-batch-details');
      return { text: details.innerText, command: details.querySelector('code').textContent, run: details.querySelector('a').getAttribute('href') };
    })()`);
    assert.match(details.text, /Robin/);
    assert.match(details.text, /rented GPU/);
    assert.equal(details.command, "thurcast board show");
    assert.equal(details.run, "/p/demo/activity?run=runner-rug%7Crugs-2");
  });

  test("the recipe is one fold at the end that says it binds no one", async () => {
    await open();
    const recipe = await browser.evaluate<{
      open: boolean;
      summary: string;
      stages: number;
      text: string;
      last: boolean;
    }>(`(() => {
      const fold = document.querySelector('details.recipe');
      const was = fold.open;
      fold.open = true;
      return { open: was, summary: fold.querySelector('summary').textContent.trim(), stages: fold.querySelectorAll('li').length, text: fold.textContent, last: fold === document.querySelector('main').lastElementChild };
    })()`);
    assert.equal(recipe.open, false);
    assert.match(recipe.summary, /^Recipe: .+ · version \d+$/);
    assert.ok(recipe.stages > 3);
    assert.match(recipe.text, /thurcast pipeline save/);
    assert.match(recipe.text, /ignore it/);
    assert.equal(recipe.last, true);
  });

  test("a step queued while the page is open appears after the next refresh", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await open();
    add(batch(world, "kites-1", ["kite"], [stage("tie-knots")]));
    await browser.until(
      `document.querySelector('[data-path-batch="kites-1"]') && document.querySelector('[data-step-name="tie-knots"]')`,
      "the step queued meanwhile",
      20_000,
    );
  });

  test("the page waits for the paths, the recipe and the summary alone, asked for together", async () => {
    await browser.viewport(VIEWPORTS[0]);
    const notWaitedFor = ["steps", "start", "workflow/graph", "inbox", "review", "capabilities", "board", "findings"];
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: notWaitedFor.map((path) => `*/api/${path}*`) });
    try {
      const { tiles } = await open("document.querySelector('[data-path-batch]')");
      assert.match(tiles.running ?? "", /^Running now 1 job/);
      const asked = await browser.evaluate<{ path: string; start: number; end: number }[]>(
        `performance.getEntriesByType("resource").filter(({ name }) => /[/]api[/]/.test(name) && !name.endsWith("/api/events")).map(({ name, startTime, responseEnd }) => ({ path: name.split("/api/")[1], start: startTime, end: responseEnd }))`,
      );
      const waitedFor = asked.filter(
        ({ path }, n) => path !== "steps" && asked.findIndex((first) => first.path === path) === n,
      );
      assert.deepEqual(waitedFor.map(({ path }) => path).sort(), ["paths", "pipeline", "summary"]);
      const firstAnswer = Math.min(...waitedFor.map(({ end }) => end));
      assert.ok(
        waitedFor.every(({ start }) => start < firstAnswer),
        `one wave: ${JSON.stringify(waitedFor)}`,
      );
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  const firstUpdate = async () => {
    const stream = await fetch(`${base}/p/demo/events`);
    let text = "";
    for await (const chunk of stream.body ?? []) {
      text += Buffer.from(chunk).toString("utf8");
      if (text.includes("\n\n")) break;
    }
    return text.slice(text.indexOf("data: ") + "data: ".length, text.indexOf("\n\n"));
  };

  for (const arrives of ["while the page loads", "after the first draw"])
    test(`one load reads each answer once when the first live update comes ${arrives}`, async () => {
      await browser.viewport(VIEWPORTS[0]);
      const update = JSON.stringify(await firstUpdate());
      const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.asked = [];
          const send = window.fetch;
          window.fetch = (...args) => { window.asked.push(String(args[0]).split("/api/")[1]); return send(...args); };
          window.EventSource = class extends EventTarget {
            constructor() { super(); window.live = this; if (${arrives === "while the page loads"}) setTimeout(() => this.update()); }
            update() { this.dispatchEvent(new MessageEvent("update", { data: ${update} })); }
            close() {}
          };`,
      });
      const asked = (after = "") =>
        browser.evaluate<string[]>(`(async () => {
          ${after}
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return window.asked.filter((path) => /^(paths|pipeline|summary)$/.test(path)).sort();
        })()`);
      try {
        await open();
        assert.deepEqual(await asked(arrives === "after the first draw" ? "window.live.update();" : ""), [
          "paths",
          "pipeline",
          "summary",
        ]);
        assert.deepEqual(
          await asked("window.live.update(); window.live.update();"),
          ["paths", "paths", "pipeline", "pipeline", "summary"],
          "two later updates at once share one read",
        );
      } finally {
        await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    });

  test("a page left before its first draw reads the batches again when it is opened later", async () => {
    await browser.viewport(VIEWPORTS[0]);
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.asked = [];
        const send = window.fetch;
        const summaryHeld = new Promise((release) => { window.releaseSummary = release; });
        window.fetch = async (...args) => {
          const path = String(args[0]).split("/api/")[1];
          window.asked.push(path);
          if (path === "summary") await summaryHeld;
          return send(...args);
        };
        window.EventSource = class extends EventTarget { close() {} };
        window.goTo = (path) => { history.pushState(null, "", path); dispatchEvent(new PopStateEvent("popstate")); };`,
    });
    const pathsAsked = "window.asked.filter((path) => path === 'paths').length";
    try {
      await browser.open(`${base}/p/demo/pipeline`, `${pathsAsked} === 1 && window.asked.includes("summary")`);
      await browser.evaluate(`goTo("/p/demo/activity"); releaseSummary();`);
      await browser.until("document.querySelector('[data-run-asset]')", "Activity");
      await browser.evaluate(`goTo("/p/demo/pipeline")`);
      await browser.until("document.querySelector('[data-path-batch]')", "the paths");
      assert.equal(await browser.evaluate<number>(pathsAsked), 2);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("a read that fails says so and is made again, with no update from the server", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await browser.send("Network.enable");
    const block = (...paths: string[]) =>
      browser.send("Network.setBlockedURLs", { urls: ["events", ...paths].map((path) => `*/${path}`) });
    try {
      await block("api/steps");
      await open("document.querySelector('main').innerText.includes('Why it failed could not be read')");
      await block();
      await browser.until(
        "document.querySelector('main').innerText.includes('the mesh has a hole')",
        "the error",
        15_000,
      );
      await block("api/paths");
      await browser.open(`${base}/p/demo/pipeline`, "document.querySelector('main').innerText.includes('Loading the')");
      await block();
      await browser.until("document.querySelector('[data-path-batch]')", "the paths", 15_000);
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  test("a page whose summary could not be read still draws", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: ["*/api/summary"] });
    try {
      await open();
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  test("a failure whose rerun passed leaves its batch and the Failed tile", async () => {
    await browser.viewport(VIEWPORTS[0]);
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch;
        window.EventSource = class extends EventTarget { constructor() { super(); window.live = this; } close() {} };
        window.fetch = async (...args) => {
          const res = await send(...args);
          if (!window.passes || !String(args[0]).endsWith("/api/paths")) return res;
          const report = await res.json();
          for (const { steps, batches } of report.paths) {
            for (const { counts } of steps) counts.blocked = 0;
            for (const each of batches) each.failed = 0;
          }
          report.answers.failed = 0;
          return new Response(JSON.stringify(report));
        };`,
    });
    try {
      await open();
      const update = JSON.stringify(await firstUpdate());
      const send = `window.live.dispatchEvent(new MessageEvent('update', { data: ${update} }))`;
      await browser.evaluate(`${send}; window.passes = true; ${send}; true`);
      await browser.until(
        `/^Failed\\s*0/.test(document.querySelector('[data-tile="failed"]').innerText)`,
        "no failure",
      );
      assert.doesNotMatch((await browser.evaluate<Shown>(SHOWN)).page, /the mesh has a hole/);
      await browser.evaluate(press('button[data-tile="failed"]'));
      assert.deepEqual(await browser.evaluate<string[]>(NAMES), []);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("a new failure is drawn together with its reason", async () => {
    await browser.viewport(VIEWPORTS[0]);
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch;
        window.EventSource = class extends EventTarget { constructor() { super(); window.live = this; } close() {} };
        window.fetch = async (...args) => {
          const res = await send(...args);
          const path = String(args[0]).split("/api/")[1];
          if (!window.fails) return res;
          if (path === "steps") return new Promise((resolve) => { window.answerSteps = () => resolve(res); });
          if (path !== "paths") return res;
          const report = await res.json();
          for (const { batches } of report.paths) for (const each of batches) if (each.name === "rugs-1") each.failed = 1;
          return new Response(JSON.stringify(report));
        };`,
    });
    const RUGS = `document.querySelector('[data-path-batch="rugs-1"]').textContent`;
    try {
      await open();
      const update = JSON.stringify(await firstUpdate());
      const send = "window.live.dispatchEvent(new MessageEvent('update', { data: " + update + " }))";
      await browser.evaluate(`${send}; window.fails = true; ${send}; true`);
      await browser.until("window.answerSteps", "the steps to be asked for");
      assert.doesNotMatch(await browser.evaluate<string>(RUGS), /1 failed|later batch/);
      await browser.evaluate("window.answerSteps()");
      await browser.until(`/1 failed/.test(${RUGS})`, "the failure");
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("a failure that a later batch made good is not failed now, and a stopped decision says why", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await browser.open(`${base}/p/redone/pipeline`, REASONS);
    const { tiles, paths, page } = await browser.evaluate<Shown>(SHOWN);
    assert.match(tiles.failed ?? "", /^Failed 0/);
    assert.doesNotMatch(page, /the mesh has a hole/);
    assert.match(page, /A later batch does the failed work again/);
    const glaze = paths.flatMap(({ steps }) => steps).find(({ name }) => name === "glaze");
    assert.deepEqual([glaze?.chips, glaze?.why], [["1 blocked"], "the glaze is wrong"]);
    await browser.evaluate(press('button[data-tile="failed"]'));
    assert.deepEqual(await browser.evaluate<string[]>(NAMES), []);
  });

  for (const viewport of VIEWPORTS)
    test(`an empty store shows zeros, the recipe and how to start (${viewport.name})`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${base}/p/bare/pipeline`, "document.querySelector('.first-use')");
      const { tiles, paths, page, wide } = await browser.evaluate<Shown>(SHOWN);
      assert.match(tiles.running ?? "", /^Running now 0 jobs/);
      assert.match(tiles.waiting ?? "", /^Waiting for you 0/);
      assert.match(tiles.failed ?? "", /^Failed 0/);
      assert.match(tiles.next ?? "", /^Next nothing/i);
      assert.match(tiles.cost ?? "", /^Cost \$0\.00/);
      assert.deepEqual(paths, []);
      assert.match(page, /Recipe: /);
      assert.match(page, /thurcast batch add/);
      assert.doesNotMatch(page, /outside the pipeline|planned/i);
      assert.equal(wide, false);
    });
});
