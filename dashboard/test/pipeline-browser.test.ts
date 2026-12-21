import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const STAGE_IDS = `[...document.querySelectorAll('.pl-row')].map((row) => row.dataset.stage)`;

describe("the pipeline editor in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-pipeline-browser-"));
    writeJson(join(root, "lantern-store", "moss-lamp", "manifest.json"), {});
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "lantern", name: "Lantern", store: join(root, "lantern-store") }],
    });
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

  test("an id another stage already has is refused, so the editor never acts on the wrong stage", async () => {
    await browser.open(`${base}/p/lantern/settings/pipeline`, "document.querySelector('.pl-row')");
    const before = await browser.evaluate<string[]>(STAGE_IDS);
    await browser.evaluate(`(() => {
      document.querySelector('.pl-row[data-stage="gate-2"] [data-action="pipeline-select"]').click();
      const id = document.querySelector('[data-pipeline-field="id"]');
      id.value = "cutout";
      id.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    assert.deepEqual(await browser.evaluate<string[]>(STAGE_IDS), before);
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('[data-pipeline-field="id"]').value`),
      "gate-2",
    );
  });

  const ICON_OF = (selector: string) =>
    `[...document.querySelectorAll('${selector}')].map((el) => el.querySelector('svg.ic use')?.getAttribute('href') ?? '')`;

  test("every stage row and every Start strip cell shows its step kind's icon, and a gate its own", async () => {
    await browser.open(`${base}/p/lantern/settings/pipeline`, "document.querySelector('.pl-row')");
    const rows = await browser.evaluate<string[]>(ICON_OF(".pl-row"));
    assert.deepEqual(
      rows.map((href) => href.split("#")[1]),
      ["image", "shield-check", "image", "scissors", "shield-check", "box", "bone"],
    );
    const columns = await browser.evaluate<string[]>(ICON_OF(".pl-preview li"));
    assert.deepEqual(columns, rows);
    await browser.open(`${base}/p/lantern/start`, "document.querySelector('.stage-cell')");
    const cells = await browser.evaluate<string[]>(ICON_OF(".stage-cell"));
    assert.equal(cells.length, 7);
    assert.ok(
      cells.every((href) => /#[a-z0-9-]+$/.test(href)),
      cells.join(", "),
    );
  });

  test("a stage's step kind, GPU name, storage root and what its gate reviews are edited in the panel", async () => {
    await browser.open(`${base}/p/lantern/settings/pipeline`, "document.querySelector('.pl-row')");
    const set = (stage: string, field: string, value: string) =>
      browser.evaluate(`(() => {
        document.querySelector('.pl-row[data-stage="${stage}"] [data-action="pipeline-select"]').click();
        const radio = document.querySelector('[data-pipeline-field="${field}"][value=' + JSON.stringify(${JSON.stringify(value)}) + ']');
        const input = radio ?? document.querySelector('[data-pipeline-field="${field}"]');
        if (radio) radio.checked = true;
        else input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
    await set("cutout", "step_kind", "bake");
    await set("cutout", "gpu", "desk-gpu");
    await set("cutout", "storage", "bulk");
    await set("gate-2", "reviews", "the baked maps");
    const row = (stage: string) =>
      browser.evaluate<string>(
        `document.querySelector('.pl-row[data-stage="${stage}"] svg.ic use').getAttribute('href')`,
      );
    assert.match(await row("cutout"), /#flame$/);
    await browser.evaluate(
      `document.querySelector('.pl-row[data-stage="cutout"] [data-action="pipeline-select"]').click()`,
    );
    const values = await browser.evaluate<string[]>(
      `["step_kind", "gpu", "storage"].map((f) => (document.querySelector('[data-pipeline-field="' + f + '"]:checked') ?? document.querySelector('[data-pipeline-field="' + f + '"]')).value)`,
    );
    assert.deepEqual(values, ["bake", "desk-gpu", "bulk"]);
    await set("cutout", "place", "rented-gpu");
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('[data-pipeline-field="gpu"]')?.value ?? ""`),
      "",
      "a GPU name only belongs to the local GPU",
    );
  });
});
