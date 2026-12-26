import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage as stageOf } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Stage = {
  id: string;
  label: string;
  kind: string;
  step_kind?: string;
  place?: string;
  decides?: string;
  storage?: string;
  tries?: number;
  board?: boolean;
};
type Card = { card: string; value: string; shown: string; href: string };
type Panel = { stage: string; cards: Card[]; limits: string; doors: string };

const KIND_SHOWN: Record<string, string> = {
  "image-generator": "Image generator",
  "3d-generator": "3D generator",
  "texture-generator": "Texture generator",
  cutout: "Cut-out",
  retopology: "Retopology",
  bake: "Bake",
  rig: "Rig",
  review: "Review",
};
const DECIDER_SHOWN: Record<string, string> = { owner: "Owner", editor: "Editor", agent: "Agent" };
const STORAGE_SHOWN: Record<string, string> = { store: "Project store", bulk: "Bulk folder" };
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function cardsWanted(stage: Stage, places: Record<string, string>, base: string): Card[] {
  const gate = stage.kind === "gate";
  const where = stage.place ? places[stage.place] : undefined;
  return [
    {
      card: "step-kind",
      value: stage.step_kind ?? "",
      shown: stage.step_kind ? (KIND_SHOWN[stage.step_kind] ?? "") : gate ? "Gate" : "Any step",
      href: `${base}/settings/pipeline?tab=fields#fields-step-kinds`,
    },
    {
      card: "compute",
      value: gate ? "" : (stage.place ?? ""),
      shown: gate ? "No compute" : where ? capitalised(where) : "Any machine",
      href: `${base}/settings/pipeline?tab=fields#fields-compute`,
    },
    {
      card: "gate",
      value: gate ? (stage.decides ?? "owner") : "",
      shown: gate ? (DECIDER_SHOWN[stage.decides ?? "owner"] ?? "") : "Nobody stops it",
      href: `${base}/settings/pipeline?tab=fields#fields-gates`,
    },
    {
      card: "storage",
      value: gate ? "" : (stage.storage ?? ""),
      shown: gate ? "Its decisions" : (STORAGE_SHOWN[stage.storage ?? "store"] ?? ""),
      href: `${base}/settings/pipeline?tab=fields#fields-storage`,
    },
  ];
}

const CONCERN_OF: Record<string, string> = {
  "step-kind": "step-kinds",
  compute: "compute",
  gate: "gates",
  storage: "storage",
};

const pickIn = (card: string, value: string) => `(() => {
  const select = document.querySelector('.stage-panel [data-card="${card}"] select');
  select.value = ${JSON.stringify(value)};
  select.dispatchEvent(new Event("change", { bubbles: true }));
})()`;

const readPanel = `(() => {
  const panel = document.querySelector('.stage-panel');
  const concernOf = ${JSON.stringify(CONCERN_OF)};
  const address = (href) => { const url = new URL(href); return url.pathname + url.search + url.hash; };
  return {
    stage: panel?.dataset.stage ?? '',
    cards: [...(panel?.querySelectorAll('[data-card]') ?? [])].map((card) => ({
      card: card.dataset.card,
      value: card.dataset.value,
      shown: card.querySelector('.stage-answer-v')?.textContent ?? 'select:' + card.querySelector('select')?.value,
      href: address(panel.querySelector('.stage-settings a[data-concern="' + concernOf[card.dataset.card] + '"]').href),
    })),
    limits: address(panel?.querySelector('.stage-settings a[data-concern="limits"]')?.href ?? location.href),
    doors: panel?.querySelector('.pf-doors pre')?.textContent ?? '',
  };
})()`;

describe("the Pipeline page's stage panel answers what, where, who and where to", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-stage-panel-"));
    const world = makeWorld();
    const drafts = batch(
      world,
      "drafts",
      ["pear"],
      [stageOf("preview", { gate: "owner", params: { files: ["a.png"] } })],
    );
    assert.equal(addBatch(world, drafts).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const shaped = batch(world, "kiln", ["plum"], [stageOf("shape"), stageOf("texture", { needs: ["shape"] })]);
    assert.equal(addBatch(world, shaped).code, 0);
    const config = join(root, "config", "dashboard.json");
    writeJson(config, { title: "Fixture", projects: [{ id: "orchard", name: "Orchard", store: world.store }] });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS[0] as (typeof VIEWPORTS)[number]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("each card of a selected stage shows the saved value and links to its settings page", async () => {
    const saved = (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as {
      pipeline: { stages: Stage[] };
      places: Record<string, string>;
    };
    const shown = saved.pipeline.stages.filter((stage) => stage.board !== false);
    assert.ok(shown.some((stage) => stage.kind === "gate"));
    assert.ok(shown.some((stage) => stage.kind !== "gate"));
    for (const stage of shown) {
      await browser.open(
        `${base}/p/orchard/pipeline?stage=${stage.id}`,
        `document.querySelector('.stage-panel [data-action="capability-door"][data-door="file"]')`,
      );
      await browser.evaluate(
        `document.querySelector('.stage-panel [data-action="capability-door"][data-door="file"]').click()`,
      );
      await browser.until(
        `document.querySelector('.stage-panel')?.dataset.stage === ${JSON.stringify(stage.id)} && !document.querySelector('.stage-panel .pf-doors pre').textContent.includes('Loading')`,
        `the panel of ${stage.id}`,
      );
      const panel = await browser.evaluate<Panel>(readPanel);
      const wanted = cardsWanted(stage, saved.places, "/p/orchard").map((c, i) =>
        panel.cards[i]?.shown.startsWith("select:") ? { ...c, shown: `select:${c.value}` } : c,
      );
      assert.deepEqual(panel.cards, wanted, stage.id);
      assert.equal(panel.limits, "/p/orchard/settings/pipeline?tab=fields#fields-limits", stage.id);
      assert.match(panel.doors, new RegExp(`"id": "${stage.id}"`), stage.id);
    }
  });

  const stageOfShape = async () => {
    const saved = (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as {
      pipeline: { stages: (Stage & { steps: string[] })[] };
    };
    const found = saved.pipeline.stages.find(({ steps }) => steps.includes("shape"));
    assert.ok(found);
    assert.ok(found.steps.includes("texture"));
    return found.id;
  };
  const CONTROLS = "document.querySelector('.stage-panel [data-card] select')";

  test("a panel opened by its address shows each asset once and never reads every step", async () => {
    await browser.open(
      `${base}/p/orchard/pipeline?stage=${await stageOfShape()}`,
      `${CONTROLS} && document.querySelector('.stage-here .station-pics a')`,
    );
    assert.deepEqual(
      await browser.evaluate(
        `[...document.querySelectorAll('.stage-here .station-pics a')].map((link) => link.getAttribute('aria-label'))`,
      ),
      ["plum: its run"],
    );
    assert.equal(
      await browser.evaluate(
        `performance.getEntriesByType("resource").filter(({ name }) => name.endsWith("/api/steps")).length`,
      ),
      0,
    );
  });

  test("an open panel does not move when the pictures and the list of its assets arrive", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch;
        const late = new Promise((release) => { window.release = release; });
        window.fetch = async (...args) => {
          if (/[/]api[/](paths|workflow[/]graph)/.test(String(args[0]))) await late;
          return send(...args);
        };`,
    });
    const HERE = `(() => {
      const here = document.querySelector('.stage-here');
      const { width, height } = here.getBoundingClientRect();
      return { width, height, words: here.querySelector('.note').textContent, pictures: here.querySelectorAll('.pic').length };
    })()`;
    try {
      await browser.open(`${base}/p/orchard/pipeline?stage=${await stageOfShape()}`, CONTROLS);
      const before = await browser.evaluate<{ words: string }>(HERE);
      assert.match(before.words, /1 here now/);
      await browser.evaluate("window.release()");
      await browser.until("document.querySelector('.stage-here a.btn[href]')", "the list");
      await browser.until("document.querySelector('.stage-here .station-pics a')", "the pictures");
      assert.deepEqual(await browser.evaluate(HERE), before);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("an open panel whose commands could not be read once gets them later", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch;
        window.refused = 0;
        window.fetch = (...args) => String(args[0]).endsWith("/api/capabilities") && window.refused++ === 0
          ? Promise.resolve(new Response("", { status: 500 }))
          : send(...args);`,
    });
    try {
      await browser.open(
        `${base}/p/orchard/pipeline?stage=${await stageOfShape()}`,
        "document.querySelector('.stage-panel')",
      );
      await browser.until("window.refused > 0", "the read that fails", 20_000);
      await browser.until(
        `/thurcast /.test(document.querySelector('.stage-panel .pf-doors')?.textContent ?? "")`,
        "the commands of the stage",
        20_000,
      );
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("on a phone an open panel hides the lines with their headings", async () => {
    await browser.viewport(VIEWPORTS.find(({ width }) => width === 390) as (typeof VIEWPORTS)[number]);
    try {
      await browser.open(
        `${base}/p/orchard/pipeline?stage=${await stageOfShape()}`,
        "document.querySelector('.stage-panel')",
      );
      assert.deepEqual(
        await browser.evaluate(
          `[...document.querySelectorAll('.path-line h3')].map((heading) => heading.getClientRects().length)`,
        ),
        [0, 0],
      );
    } finally {
      await browser.viewport(VIEWPORTS[0] as (typeof VIEWPORTS)[number]);
    }
  });

  test("a selected gate column takes the quiet tone, not the coral, and its label the text colour", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple .is-gate')");
    await browser.evaluate(`document.querySelector('.workflow-simple .is-gate [data-action="stage-pick"]').click()`);
    const colours = await browser.evaluate<{ fill: string; label: string; tone: string; text: string }>(`(() => {
      const column = document.querySelector('.workflow-simple .is-gate .stage-col');
      const probe = document.createElement('span');
      document.body.append(probe);
      probe.style.color = 'var(--g3)';
      const tone = getComputedStyle(probe).color;
      probe.style.color = 'var(--text)';
      const text = getComputedStyle(probe).color;
      probe.remove();
      return {
        fill: getComputedStyle(column).backgroundColor,
        label: getComputedStyle(column.querySelector('.row-label')).color,
        tone,
        text,
      };
    })()`);
    assert.equal(colours.fill, colours.tone);
    assert.equal(colours.label, colours.text);
  });

  test("the lead says how many assets wait for you and how many run", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.place-lead').textContent`),
      /^\d+ (asset waits|assets wait) for you\. \d+ (job is|jobs are) running\.$/,
    );
  });

  test("the compute card names the GPU a stage is pinned to", async () => {
    const api = `${base}/p/orchard/api/pipeline`;
    const saved = (await (await fetch(api)).json()) as {
      version: number;
      pipeline: { stages: (Stage & { gpu?: string })[] };
    };
    const pinned = saved.pipeline.stages.find((stage) => stage.place === "local-gpu");
    assert.ok(pinned);
    pinned.gpu = "card-a";
    const res = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ pipeline: saved.pipeline, base: saved.version }),
    });
    assert.equal(res.status, 200, await res.text());
    await browser.open(`${base}/p/orchard/pipeline?stage=${pinned.id}`, "document.querySelector('.stage-panel')");
    await browser.until(`document.querySelector('.stage-panel')?.dataset.stage === "${pinned.id}"`, "the pinned stage");
    const note = await browser.evaluate<string>(
      `document.querySelector('.stage-panel [data-card="compute"]').getAttribute('title')`,
    );
    assert.ok(note.startsWith("Pinned to GPU card-a."), note);
  });

  test("a card's select changes the stage in place and Save as version appends the next version", async () => {
    const api = `${base}/p/orchard/api/pipeline`;
    const before = (await (await fetch(api)).json()) as {
      version: number;
      places: Record<string, string>;
      pipeline: { stages: Stage[] };
    };
    const stage = before.pipeline.stages.find(
      (s) => s.kind !== "gate" && s.board !== false && s.place !== "local-cpu" && s.place !== "local-gpu",
    );
    const gate = before.pipeline.stages.find((s) => s.kind === "gate" && s.board !== false);
    assert.ok(stage && gate);
    await browser.open(`${base}/p/orchard/pipeline?stage=${gate.id}`, "document.querySelector('.stage-panel')");
    await browser.until(
      `document.querySelector('.stage-panel')?.dataset.stage === "${gate.id}" && document.querySelector('.stage-panel select[data-pick-field]')`,
      "the gate's pills",
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.stage-panel select[data-pick-field]')].map((b) => b.closest('[data-card]').dataset.card + ':' + b.dataset.pickField)`,
      ),
      ["gate:decides"],
    );
    await browser.open(`${base}/p/orchard/pipeline?stage=${stage.id}`, "document.querySelector('.stage-panel select')");
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.stage-panel .pf-dirty').length`), 0);
    await browser.evaluate(pickIn("compute", "local-cpu"));
    await browser.until(
      `document.querySelector('.stage-panel [data-card="compute"]')?.dataset.value === "local-cpu" && /1 unsaved change/.test(document.querySelector('.stage-panel .pf-dirty')?.textContent ?? '')`,
      "the changed compute card and the save bar",
    );
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('.stage-panel [data-action="pipeline-save"]').textContent`,
      ),
      `Save as version ${before.version + 1}`,
    );
    await browser.evaluate(`document.querySelector('.stage-panel [data-action="pipeline-save"]').click()`);
    await browser.until(
      `/version ${before.version + 1} saved/.test(document.getElementById('toasts')?.textContent ?? '') && !document.querySelector('.stage-panel .pf-dirty')`,
      "the saved version",
    );
    const after = (await (await fetch(api)).json()) as { version: number; pipeline: { stages: Stage[] } };
    assert.equal(after.version, before.version + 1);
    assert.equal(after.pipeline.stages.find((s) => s.id === stage.id)?.place, "local-cpu");
  });

  test("a version saved elsewhere reaches the open panel, so its next save does not undo it", async () => {
    const api = `${base}/p/orchard/api/pipeline`;
    const saved = (await (await fetch(api)).json()) as { version: number; pipeline: { stages: Stage[] } };
    const stage = saved.pipeline.stages.find((s) => s.kind !== "gate" && s.board !== false && s.place !== "any");
    assert.ok(stage);
    await browser.open(`${base}/p/orchard/pipeline?stage=${stage.id}`, "document.querySelector('.stage-panel')");
    await browser.until(`document.querySelector('.stage-panel')?.dataset.stage === "${stage.id}"`, "the stage");
    Object.assign(stage, { place: "any", gpu: undefined });
    const res = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ pipeline: saved.pipeline, base: saved.version }),
    });
    assert.equal(res.status, 200, await res.text());
    await browser.until(
      `document.querySelector('.stage-panel [data-card="compute"]')?.dataset.value === "any"`,
      "the version saved elsewhere in the panel",
    );
  });

  test("a save on a draft another editor overtook says it changed elsewhere and reloads the newest", async () => {
    const api = `${base}/p/orchard/api/pipeline`;
    const saved = (await (await fetch(api)).json()) as { version: number; pipeline: { stages: Stage[] } };
    const stage = saved.pipeline.stages.find((s) => s.kind !== "gate" && s.board !== false);
    assert.ok(stage);
    await browser.open(`${base}/p/orchard/pipeline?stage=${stage.id}`, "document.querySelector('.stage-panel')");
    const mine = stage.place === "local-cpu" ? "any" : "local-cpu";
    const theirs = mine === "any" ? "local-gpu" : "any";
    await browser.until(
      `document.querySelector('.stage-panel')?.dataset.stage === "${stage.id}" && document.querySelector('.stage-panel [data-card="compute"] select option[value="${mine}"]')`,
      "the stage's compute pills",
    );
    await browser.evaluate(pickIn("compute", mine));
    await browser.until("document.querySelector('.stage-panel .pf-dirty')", "the unsaved change");
    Object.assign(stage, { place: theirs, gpu: undefined });
    const elsewhere = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ pipeline: saved.pipeline, base: saved.version }),
    });
    assert.equal(elsewhere.status, 200, await elsewhere.text());
    await browser.evaluate(`document.querySelector('.stage-panel [data-action="pipeline-save"]').click()`);
    await browser.until(
      `/changed elsewhere/i.test(document.querySelector('.stage-panel .pf-conflict')?.textContent ?? '')`,
      "the changed-elsewhere note",
    );
    assert.equal(((await (await fetch(api)).json()) as { version: number }).version, saved.version + 1);
    await browser.evaluate(`document.querySelector('.stage-panel [data-action="pipeline-reload"]').click()`);
    await browser.until(
      `!document.querySelector('.stage-panel .pf-conflict') && !document.querySelector('.stage-panel .pf-dirty') && document.querySelector('.stage-panel [data-card="compute"]')?.dataset.value === "${theirs}"`,
      "the newest version in the panel",
    );
  });

  test("a version saved elsewhere under an unsaved draft says it changed elsewhere once the page refreshes, and saves nothing", async () => {
    const api = `${base}/p/orchard/api/pipeline`;
    const saved = (await (await fetch(api)).json()) as { version: number; pipeline: { stages: Stage[] } };
    const stage = saved.pipeline.stages.find((s) => s.kind !== "gate" && s.board !== false);
    assert.ok(stage);
    await browser.open(`${base}/p/orchard/pipeline?stage=${stage.id}`, "document.querySelector('.stage-panel')");
    const mine = stage.place === "local-cpu" ? "any" : "local-cpu";
    const theirs = mine === "any" ? "local-gpu" : "any";
    await browser.until(
      `document.querySelector('.stage-panel [data-card="compute"] select option[value="${mine}"]')`,
      "the stage's compute pills",
    );
    await browser.evaluate(pickIn("compute", mine));
    await browser.until("document.querySelector('.stage-panel .pf-dirty')", "the unsaved change");
    Object.assign(stage, { place: theirs, gpu: undefined });
    const elsewhere = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ pipeline: saved.pipeline, base: saved.version }),
    });
    assert.equal(elsewhere.status, 200, await elsewhere.text());
    await browser.until(
      `/changed elsewhere/i.test(document.querySelector('.stage-panel .pf-conflict')?.textContent ?? '')`,
      "the changed-elsewhere note after a refresh",
      15_000,
    );
    assert.equal(
      await browser.evaluate<number>(
        "document.querySelectorAll('.stage-panel [data-action=\"pipeline-save\"]').length",
      ),
      0,
    );
    await browser.evaluate(`document.querySelector('.stage-panel [data-action="pipeline-reload"]').click()`);
    await browser.until(
      `!document.querySelector('.stage-panel .pf-conflict') && document.querySelector('.stage-panel [data-card="compute"]')?.dataset.value === "${theirs}"`,
      "the newest version in the panel",
    );
    assert.equal(((await (await fetch(api)).json()) as { version: number }).version, saved.version + 1);
  });

  test("a version saved while Settings was open reaches the panel after moving to the Pipeline page", async () => {
    const api = `${base}/p/orchard/api/pipeline`;
    const saved = (await (await fetch(api)).json()) as { version: number; pipeline: { stages: Stage[] } };
    const stage = saved.pipeline.stages.find((s) => s.kind !== "gate" && s.board !== false);
    assert.ok(stage);
    await browser.open(
      `${base}/p/orchard/settings/pipeline?tab=fields`,
      "document.querySelector('.pf-row [data-pick-field=\"place\"]')",
    );
    Object.assign(stage, { place: stage.place === "local-cpu" ? "any" : "local-cpu", gpu: undefined });
    const res = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ pipeline: saved.pipeline, base: saved.version }),
    });
    assert.equal(res.status, 200, await res.text());
    await browser.evaluate(`document.querySelector('#side a[data-entry="Pipeline"]').click()`);
    await browser.until("document.querySelector('.workflow-simple [data-row]')", "the Pipeline page");
    await browser.evaluate(
      `history.pushState(null, "", "/p/orchard/pipeline?stage=${stage.id}"); dispatchEvent(new PopStateEvent("popstate"))`,
    );
    await browser.until(
      `document.querySelector('.stage-panel')?.dataset.stage === "${stage.id}" && document.querySelector('.stage-panel [data-card="compute"]')?.dataset.value === "${stage.place}"`,
      "the version saved elsewhere in the panel",
    );
  });

  test("the header holds Edit stages and a quiet Start a run", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    const tools = await browser.evaluate<string>(`document.querySelector('.workflow-tools').textContent`);
    assert.match(tools, /Edit stages/);
    assert.match(tools, /Start a run/);
  });
});
