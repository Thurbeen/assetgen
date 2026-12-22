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
type Card = { card: string; value: string; href: string };
type Panel = { stage: string; cards: Card[]; limits: string; doors: string };

const cardsWanted = (stage: Stage, base: string): Card[] => [
  { card: "step-kind", value: stage.step_kind ?? "", href: `${base}/settings/step-kinds` },
  { card: "compute", value: stage.kind === "gate" ? "" : (stage.place ?? ""), href: `${base}/settings/compute` },
  { card: "gate", value: stage.kind === "gate" ? (stage.decides ?? "owner") : "", href: `${base}/settings/gates` },
  { card: "storage", value: stage.kind === "gate" ? "" : (stage.storage ?? ""), href: `${base}/settings/storage` },
];

const readPanel = `(() => {
  const panel = document.querySelector('.stage-panel');
  return {
    stage: panel?.dataset.stage ?? '',
    cards: [...(panel?.querySelectorAll('[data-card]') ?? [])].map((card) => ({
      card: card.dataset.card,
      value: card.dataset.value,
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
    const saved = (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as { pipeline: { stages: Stage[] } };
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
      assert.deepEqual(panel.cards, cardsWanted(stage, "/p/orchard"), stage.id);
      assert.equal(panel.limits, "/p/orchard/settings/limits", stage.id);
      assert.match(panel.doors, new RegExp(`"id": "${stage.id}"`), stage.id);
    }
  });

  test("the header offers a run and says what runs now and what waits on you", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.pipeline-summary')");
    const header = await browser.evaluate<{ start: string; running: string; waiting: string }>(`({
      start: document.querySelector('[data-action="start-run"]')?.textContent.trim() ?? '',
      running: document.querySelector('.pipeline-summary [data-summary="running"]')?.textContent ?? '',
      waiting: document.querySelector('.pipeline-summary [data-summary="waiting"]')?.textContent ?? '',
    })`);
    assert.equal(header.start, "Start a run");
    assert.match(header.running, /Running now/);
    assert.match(header.waiting, /Waits on you/);
  });
});
