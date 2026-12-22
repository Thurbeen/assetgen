import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const SECRET = "s3cret-for-the-settings-browser";
const chromium = findChromium();
const SIZES = VIEWPORTS.filter(({ name }) => name === "desktop" || name === "phone-390");

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const VISIBLE_DIALOG = `document.querySelector("dialog.fleet-dialog[open]")`;

describe("the storage roots dialog in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  let config: string;
  let bulk: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-browser-"));
    writeJson(join(root, "synced", "lantern-store", "moss-lamp", "manifest.json"), {});
    bulk = join(root, "bulk", "lantern");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    config = join(root, "config", "thurcast", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      bulk_root: join(root, "bulk"),
      projects: [{ id: "lantern", name: "Lantern", store: join(root, "synced", "lantern-store") }],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  for (const viewport of SIZES)
    test(`at ${viewport.name}, a bulk folder is checked, confirmed and saved, and nothing moves`, async () => {
      const target = join(root, `disk-${viewport.name}`, "lantern");
      writeJson(join(bulk, "moss-lamp", "shape", "r1", "model.json"), {});
      await browser.viewport(viewport);
      await browser.open(
        `${base}/p/lantern/settings/projects`,
        `document.querySelector('[data-action="settings-root"]')`,
      );
      await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
      await browser.evaluate(
        `document.querySelector('[data-action="settings-root"][data-field="bulk"][data-project="lantern"]').click()`,
      );
      await browser.until(`${VISIBLE_DIALOG}?.querySelector('input[name="path"]')`, "the folder dialog");
      await browser.evaluate(`(() => {
        const input = ${VISIBLE_DIALOG}.querySelector('input[name="path"]');
        input.value = ${JSON.stringify(target)};
        ${VISIBLE_DIALOG}.querySelector('button[value="ok"]').click();
      })()`);
      await browser.until(`${VISIBLE_DIALOG}?.querySelector(".roots-found")`, "the check's result");
      const shown = await browser.evaluate<{ text: string; fits: boolean }>(`(() => {
        const dialog = ${VISIBLE_DIALOG};
        const r = dialog.getBoundingClientRect();
        return { text: dialog.textContent, fits: r.left >= 0 && r.right <= innerWidth };
      })()`);
      assert.ok(shown.fits, `${viewport.name}: the dialog fits the screen`);
      assert.match(shown.text, /Nothing is moved, copied or deleted/);
      assert.match(shown.text, /server copy/);
      assert.match(shown.text, /Free space/);
      assert.match(shown.text, /stay there/);
      assert.match(shown.text, /I will move the files myself/);
      await browser.evaluate(`(() => {
        const dialog = ${VISIBLE_DIALOG};
        dialog.querySelector('input[name="confirmEmpty"]').checked = true;
        dialog.querySelector('button[value="ok"]').click();
      })()`);
      await browser.until(
        `[...document.querySelectorAll(".roots-path")].some((path) => path.textContent === ${JSON.stringify(target)})`,
        "the new bulk folder in the table",
      );
      assert.equal(JSON.parse(readFileSync(config, "utf8")).projects[0].bulk, target);
      assert.deepEqual(readdirSync(bulk), ["moss-lamp"]);
      assert.deepEqual(readdirSync(target), []);
      bulk = target;
    });
});
