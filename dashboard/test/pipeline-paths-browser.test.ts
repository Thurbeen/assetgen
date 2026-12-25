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
  badge: string;
  lines: {
    heading: string;
    quiet: string;
    steps: {
      name: string;
      label: string;
      meta: string;
      counts: string[];
      pictures: number;
      gate: boolean;
      why: string;
    }[];
  }[];
  decision: string;
  finished: string;
  failed: string;
  blocked: string;
  page: string;
  wide: boolean;
};

const SHOWN = `(() => {
  const text = (scope, selector) => scope.querySelector(selector)?.textContent.trim().replace(/\\s+/g, " ") ?? "";
  return {
    badge: text(document, '#side a[href$="/review"] .count'),
    lines: [...document.querySelectorAll('[data-path]')].map((line) => ({
      heading: text(line, 'h3'),
      quiet: text(line, 'header .note'),
      steps: [...line.querySelectorAll('.station')].map((step) => ({
        name: step.dataset.stepName,
        label: text(step, '.row-label'),
        meta: text(step, '.row-meta'),
        counts: [...step.querySelectorAll('.station-count')].map((count) => count.textContent.trim()),
        pictures: step.querySelectorAll('.station-pics .pic').length,
        gate: step.classList.contains('is-gate'),
        why: text(step, '.row-reason'),
      })),
    })),
    decision: text(document, '.next-decision'),
    finished: text(document, '[aria-label="Finished"]'),
    failed: text(document, '[aria-label="Failed"]'),
    blocked: text(document, '[aria-label="Blocked"]'),
    page: document.querySelector('main').innerText,
    wide: document.documentElement.scrollWidth > innerWidth,
  };
})()`;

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

  const REASONS = "document.querySelector('.station .row-reason')";
  const open = async (ready = REASONS) => {
    await browser.open(`${base}/p/demo/pipeline`, ready);
    return browser.evaluate<Shown>(SHOWN);
  };

  for (const viewport of VIEWPORTS)
    test(`the lines, the next decision and the panels say what the store holds (${viewport.name})`, async () => {
      await browser.viewport(viewport);
      const { badge, lines, decision, finished, failed, blocked, page, wide } = await open();
      assert.equal(badge, "2");
      const lineWith = (name: string) => lines.find(({ steps }) => steps.some((step) => step.name === name));
      const boxes = lineWith("fold");
      assert.equal(boxes?.quiet, "no approval asked");
      assert.deepEqual(boxes?.steps, [
        {
          name: "fold",
          label: "fold",
          meta: "this machine",
          counts: ["1 failed", "1 done"],
          pictures: 2,
          gate: false,
          why: "",
        },
        {
          name: "crease",
          label: "crease",
          meta: "this machine",
          counts: ["1 blocked", "1 done"],
          pictures: 2,
          gate: false,
          why: "Blocked: fold is not produced yet",
        },
      ]);
      const [glaze] = lineWith("glaze")?.steps ?? [];
      assert.equal(lineWith("glaze")?.quiet, "");
      assert.deepEqual([glaze?.gate, glaze?.counts], [true, ["2 waiting for you"]]);
      const [weave] = lineWith("weave")?.steps ?? [];
      assert.equal(weave?.meta, "this machine, rented GPU");
      assert.deepEqual(lineWith("knit")?.steps[0]?.counts, ["1 running"]);
      assert.equal(lines.length, 5);
      assert.ok(lines.every(({ heading }) => heading !== ""));
      assert.match(decision, /^Your next decision\s*(blue|red)-mug.*Review 2$/);
      assert.match(finished, /^Finished/);
      assert.match(failed, /^Failed 1\s*chest fold\s*the mesh has a hole/);
      assert.match(failed, /thurcast /);
      assert.match(blocked, /^Blocked 2.*crease: fold is not produced yet.*weave: queued on hold until it is released/);
      assert.doesNotMatch(page, /outside the pipeline|planned/i);
      assert.equal(
        await browser.evaluate(
          `document.querySelectorAll('.path-tiles, .path-card, .path-batch, .recipe, [role="progressbar"], #workflow-toggle').length`,
        ),
        0,
      );
      assert.equal(wide, false);
    });

  test("a step queued while the page is open appears after the next refresh", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await open();
    add(batch(world, "kites-1", ["kite"], [stage("tie-knots")]));
    await browser.until(`document.querySelector('[data-step-name="tie-knots"]')`, "the step queued meanwhile", 20_000);
  });

  test("the page waits for the paths, the recipe and the summary alone, asked for together", async () => {
    await browser.viewport(VIEWPORTS[0]);
    const notWaitedFor = ["steps", "start", "workflow/graph", "inbox", "review", "capabilities", "board", "findings"];
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: notWaitedFor.map((path) => `*/api/${path}*`) });
    try {
      const { page } = await open("document.querySelector('.next-decision h2')");
      assert.match(page, /1 job is running/);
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
      await browser.until("document.querySelector('.station')", "the paths");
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
      await browser.until("document.querySelector('.station')", "the paths", 15_000);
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

  test("a failure whose rerun passed leaves the Failed panel", async () => {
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
      await browser.until("!document.querySelector('[aria-label=\"Failed\"]')", "no failure");
      assert.doesNotMatch((await browser.evaluate<Shown>(SHOWN)).page, /the mesh has a hole/);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("a new problem is drawn once every reason is read", async () => {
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
          for (const { batches } of report.paths) for (const each of batches) if (each.name === "rugs-1") Object.assign(each, { standing: "refused", title: "Winter rugs", reason: "the loom is broken" });
          return new Response(JSON.stringify(report));
        };`,
    });
    const FAILED = `document.querySelector('[aria-label="Failed"]').textContent`;
    try {
      await open();
      const update = JSON.stringify(await firstUpdate());
      const send = "window.live.dispatchEvent(new MessageEvent('update', { data: " + update + " }))";
      await browser.evaluate(`${send}; window.fails = true; ${send}; true`);
      await browser.until("window.answerSteps", "the steps to be asked for");
      assert.doesNotMatch(await browser.evaluate<string>(FAILED), /the loom is broken/);
      await browser.evaluate("window.answerSteps()");
      await browser.until(`/Winter rugs was refused: the loom is broken/.test(${FAILED})`, "the refusal");
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("a failure that a later batch made good is not called failed while the reasons load", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: ["*/api/steps", "*/events"] });
    try {
      await browser.open(`${base}/p/redone/pipeline`, "document.querySelector('.station')");
      assert.equal((await browser.evaluate<Shown>(SHOWN)).failed, "");
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  test("a failure that a later batch made good is not failed now, and a stopped decision says why", async () => {
    await browser.viewport(VIEWPORTS[0]);
    await browser.open(`${base}/p/redone/pipeline`, REASONS);
    const { failed, lines, page } = await browser.evaluate<Shown>(SHOWN);
    assert.equal(failed, "");
    assert.doesNotMatch(page, /the mesh has a hole/);
    const glaze = lines.flatMap(({ steps }) => steps).find(({ name }) => name === "glaze");
    assert.deepEqual([glaze?.counts, glaze?.why], [["1 blocked"], "Blocked: the glaze is wrong"]);
  });

  for (const viewport of VIEWPORTS)
    test(`an empty store says how to start and draws no planned step (${viewport.name})`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${base}/p/bare/pipeline`, "document.querySelector('.first-use')");
      const { lines, decision, finished, page, wide } = await browser.evaluate<Shown>(SHOWN);
      assert.deepEqual(lines, []);
      assert.match(decision, /Nothing waits for you/);
      assert.match(finished, /Nothing has finished yet/);
      assert.match(page, /thurcast batch add/);
      assert.doesNotMatch(page, /outside the pipeline|planned/i);
      assert.equal(wide, false);
    });
});
