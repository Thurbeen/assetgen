import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld } from "../../core/test/runner/support.ts";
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
      href: `${base}/settings/step-kinds`,
    },
    {
      card: "compute",
      value: gate ? "" : (stage.place ?? ""),
      shown: gate ? "No compute" : where ? capitalised(where) : "Any machine",
      href: `${base}/settings/compute`,
    },
    {
      card: "gate",
      value: gate ? (stage.decides ?? "owner") : "",
      shown: gate ? (DECIDER_SHOWN[stage.decides ?? "owner"] ?? "") : "Nobody stops it",
      href: `${base}/settings/gates`,
    },
    {
      card: "storage",
      value: gate ? "" : (stage.storage ?? ""),
      shown: gate ? "Its decisions" : (STORAGE_SHOWN[stage.storage ?? "store"] ?? ""),
      href: `${base}/settings/storage`,
    },
  ];
}

const readPanel = `(() => {
  const panel = document.querySelector('.stage-panel');
  return {
    stage: panel?.dataset.stage ?? '',
    cards: [...(panel?.querySelectorAll('[data-card]') ?? [])].map((card) => ({
      card: card.dataset.card,
      value: card.dataset.value,
      shown: card.querySelector('.stage-answer-v')?.textContent ?? '',
      href: new URL(card.querySelector('a').href).pathname,
    })),
    limits: new URL(panel?.querySelector('.stage-limits a')?.href ?? location.href).pathname,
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
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.stage-panel .pf-doors')");
    await browser.evaluate(
      `document.querySelector('.stage-panel [data-action="capability-door"][data-door="file"]').click()`,
    );
    for (const stage of shown) {
      await browser.evaluate(`document.querySelector('[data-row="${stage.id}"] [data-action="stage-pick"]').click()`);
      await browser.until(
        `document.querySelector('.stage-panel')?.dataset.stage === ${JSON.stringify(stage.id)} && !document.querySelector('.stage-panel .pf-doors pre').textContent.includes('Loading')`,
        `the panel of ${stage.id}`,
      );
      const panel = await browser.evaluate<Panel>(readPanel);
      assert.deepEqual(panel.cards, cardsWanted(stage, saved.places, "/p/orchard"), stage.id);
      assert.equal(panel.limits, "/p/orchard/settings/limits", stage.id);
      assert.match(panel.doors, new RegExp(`"id": "${stage.id}"`), stage.id);
    }
  });

  test("a selected gate column fills with the action colour and its label takes the action ink", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple .is-gate')");
    await browser.evaluate(`document.querySelector('.workflow-simple .is-gate [data-action="stage-pick"]').click()`);
    const colours = await browser.evaluate<{ fill: string; label: string; action: string; ink: string }>(`(() => {
      const column = document.querySelector('.workflow-simple .is-gate .stage-col');
      const probe = document.createElement('span');
      document.body.append(probe);
      probe.style.color = 'var(--action)';
      const action = getComputedStyle(probe).color;
      probe.style.color = 'var(--action-ink)';
      const ink = getComputedStyle(probe).color;
      probe.remove();
      return {
        fill: getComputedStyle(column).backgroundColor,
        label: getComputedStyle(column.querySelector('.row-label')).color,
        action,
        ink,
      };
    })()`);
    assert.equal(colours.fill, colours.action);
    assert.equal(colours.label, colours.ink);
  });

  test("the header says what runs now and what waits on you, from /api/home", async () => {
    const home = (await (await fetch(`${base}/p/orchard/api/home`)).json()) as {
      running: { text: string }[];
      waiting: { text: string }[];
    };
    await browser.open(
      `${base}/p/orchard/pipeline`,
      "document.querySelector('.pipeline-summary') && !document.querySelector('.pipeline-summary').textContent.includes('loading')",
    );
    const header = await browser.evaluate<{ running: string; waiting: string }>(`({
      running: document.querySelector('.pipeline-summary [data-summary="running"]')?.textContent ?? '',
      waiting: document.querySelector('.pipeline-summary [data-summary="waiting"]')?.textContent ?? '',
    })`);
    assert.ok(header.running.startsWith("Running now"), header.running);
    assert.ok(header.running.includes(home.running[0]?.text ?? "nothing"), header.running);
    assert.ok(header.waiting.startsWith("Waits on you"), header.waiting);
    assert.ok(header.waiting.includes(home.waiting[0]?.text ?? "nothing"), header.waiting);
  });

  test("Start a run shows the queue and run commands and offers to copy them", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('[data-action=\"start-run\"]')");
    await browser.evaluate(`document.querySelector('[data-action="start-run"]').click()`);
    await browser.until(`document.querySelector('dialog[open] .start-run-commands')`, "the Start a run dialog");
    const commands = await browser.evaluate<string>(
      `document.querySelector('dialog[open] .start-run-commands').textContent`,
    );
    assert.match(commands, /batch add my-assets\.json --project 'orchard'/);
    assert.match(commands, /batch run \[BATCH\] --project 'orchard'/);
    await browser.evaluate(`(() => {
      window.copiedText = null;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.copiedText = text; } } });
      document.querySelector('dialog[open] button[value="ok"]').click();
    })()`);
    await browser.until(
      `/Commands copied/.test(document.getElementById('toasts')?.textContent ?? '')`,
      "the copy toast",
    );
    assert.equal(await browser.evaluate<string>("window.copiedText"), commands);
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
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    await browser.evaluate(`document.querySelector('[data-row="${pinned.id}"] [data-action="stage-pick"]').click()`);
    await browser.until(`document.querySelector('.stage-panel')?.dataset.stage === "${pinned.id}"`, "the pinned stage");
    const note = await browser.evaluate<string>(
      `document.querySelector('.stage-panel [data-card="compute"] .note').textContent`,
    );
    assert.ok(note.startsWith("Pinned to GPU card-a."), note);
  });

  test("a card's pills change the stage in place and Save as version appends the next version", async () => {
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
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    await browser.evaluate(`document.querySelector('[data-row="${gate.id}"] [data-action="stage-pick"]').click()`);
    await browser.until(
      `document.querySelector('.stage-panel')?.dataset.stage === "${gate.id}" && document.querySelector('.stage-panel [data-action="pipeline-pick"]')`,
      "the gate's pills",
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...new Set([...document.querySelectorAll('.stage-panel [data-action="pipeline-pick"]')].map((b) => b.closest('[data-card]').dataset.card + ':' + b.dataset.field))]`,
      ),
      ["gate:decides"],
    );
    await browser.evaluate(`document.querySelector('[data-row="${stage.id}"] [data-action="stage-pick"]').click()`);
    await browser.until(`document.querySelector('.stage-panel')?.dataset.stage === "${stage.id}"`, "the run stage");
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.stage-panel .pf-dirty').length`), 0);
    await browser.evaluate(
      `document.querySelector('.stage-panel [data-card="compute"] [data-action="pipeline-pick"][data-value="local-cpu"]').click()`,
    );
    const cpu = (before.places["local-cpu"] ?? "").replace(/^./, (c) => c.toUpperCase());
    await browser.until(
      `document.querySelector('.stage-panel [data-card="compute"] .stage-answer-v')?.textContent === ${JSON.stringify(cpu)} && /1 unsaved change/.test(document.querySelector('.stage-panel .pf-dirty')?.textContent ?? '')`,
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
    await browser.open(
      `${base}/p/orchard/pipeline`,
      "document.querySelector('.stage-panel [data-action=\"pipeline-pick\"]')",
    );
    await browser.evaluate(`document.querySelector('[data-row="${stage.id}"] [data-action="stage-pick"]').click()`);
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
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    await browser.evaluate(`document.querySelector('[data-row="${stage.id}"] [data-action="stage-pick"]').click()`);
    const mine = stage.place === "local-cpu" ? "any" : "local-cpu";
    const theirs = mine === "any" ? "local-gpu" : "any";
    await browser.until(
      `document.querySelector('.stage-panel')?.dataset.stage === "${stage.id}" && document.querySelector('.stage-panel [data-card="compute"] [data-action="pipeline-pick"][data-value="${mine}"]')`,
      "the stage's compute pills",
    );
    await browser.evaluate(
      `document.querySelector('.stage-panel [data-card="compute"] [data-action="pipeline-pick"][data-value="${mine}"]').click()`,
    );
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
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    await browser.evaluate(`document.querySelector('[data-row="${stage.id}"] [data-action="stage-pick"]').click()`);
    const mine = stage.place === "local-cpu" ? "any" : "local-cpu";
    const theirs = mine === "any" ? "local-gpu" : "any";
    await browser.until(
      `document.querySelector('.stage-panel [data-card="compute"] [data-action="pipeline-pick"][data-value="${mine}"]')`,
      "the stage's compute pills",
    );
    await browser.evaluate(
      `document.querySelector('.stage-panel [data-card="compute"] [data-action="pipeline-pick"][data-value="${mine}"]').click()`,
    );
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
      `${base}/p/orchard/settings/compute`,
      "document.querySelector('.pf-row [data-action=\"pipeline-pick\"]')",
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
    await browser.evaluate(`document.querySelector('[data-row="${stage.id}"] [data-action="stage-pick"]').click()`);
    await browser.until(
      `document.querySelector('.stage-panel')?.dataset.stage === "${stage.id}" && document.querySelector('.stage-panel [data-card="compute"]')?.dataset.value === "${stage.place}"`,
      "the version saved elsewhere in the panel",
    );
  });

  test("the header holds the waiting count and Start a run; Edit stages sits under the stages", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    const tools = await browser.evaluate<string>(`document.querySelector('.workflow-tools').textContent`);
    assert.doesNotMatch(tools, /Edit stages|Show steps/);
    assert.match(await browser.evaluate<string>(`document.querySelector('.stage-legend').textContent`), /Edit stages/);
  });
});
