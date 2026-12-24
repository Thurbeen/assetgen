import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const TOKEN = "launch-token-for-wizard-tests";
const chromium = findChromium();
const SIZES = VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-390");

function stub(folder: string, name: string, script: string) {
  writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, name), 0o755);
}

const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
const shown = (text: string) => `document.querySelector("#wizard")?.textContent.includes(${JSON.stringify(text)})`;

describe("the onboarding wizard in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;

  before(async () => {
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
  });

  const click = (selector: string) => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const fill = async (name: string, text: string) => {
    await browser.evaluate(`document.querySelector('[name="${name}"]').focus()`);
    await browser.type(text);
  };
  const fitsTheWidth = () => browser.evaluate<boolean>("document.scrollingElement.scrollWidth <= window.innerWidth");
  const smallTargets = () =>
    browser.evaluate<string[]>(
      `[...document.querySelectorAll("#wizard button, #wizard a.btn, #wizard input, #wizard select")].filter((el) => { const r = el.getBoundingClientRect(); return r.height < 44; }).map((el) => el.outerHTML.slice(0, 60))`,
    );
  const snapshot = async (viewport: Viewport, step: string) => {
    const folder = process.env.WIZARD_SCREENSHOTS;
    if (!folder) return;
    const { data } = (await browser.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${viewport.name}-${step}.png`), Buffer.from(data, "base64"));
  };

  for (const viewport of SIZES)
    test(`walks every step to the new project's Ideas at ${viewport.name} size`, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "thurcast-wizard-")));
      const home = join(root, "home");
      const bin = join(root, "bin");
      mkdirSync(join(home, ".config", "thurcast"), { recursive: true });
      mkdirSync(bin);
      stub(
        bin,
        "fleet",
        'case "$1" in --version) echo "fleet 9.9.9";; doctor) echo "warn  version  fleet  restart the service"; exit 0;; esac',
      );
      stub(bin, "claude", 'case "$1" in --version) echo "1.0.0 (Claude Code)";; auth) exit 1;; esac');
      const { server, base } = await startDashboard([], {
        env: { HOME: home, PATH: bin, THURCAST_APP_TOKEN: TOKEN },
        stdin: "pipe",
      });
      try {
        await browser.viewport(viewport);
        await browser.open(`${base}/`, shown("Open this page from the desktop app"));
        await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(TOKEN)})`);
        await browser.open(`${base}/welcome`, shown("fleet 9.9.9"));
        assert.ok(await browser.evaluate<boolean>(shown("restart the service")), "doctor's warning is shown");
        assert.ok(await fitsTheWidth(), "the Fleet step fits the width");
        assert.deepEqual(await smallTargets(), []);
        await snapshot(viewport, "1-fleet");

        await click('[data-action="next"]');
        await browser.until(shown("Not signed in"), "the harness step");
        assert.ok(await browser.evaluate<boolean>(shown("claude auth login")), "the sign-in command is shown");
        assert.ok(
          await browser.evaluate<boolean>(`document.querySelector('[data-copy="claude auth login"]') !== null`),
        );
        assert.ok(
          (await browser.evaluate<boolean>(shown("Codex"))) && (await browser.evaluate<boolean>(shown("Not found"))),
        );
        assert.ok(await fitsTheWidth(), "the harness step fits the width");
        await snapshot(viewport, "2-harness");

        await click('[data-action="skip"]');
        await browser.until(`document.querySelector('[name="name"]')`, "the project form");
        const progressFile = join(home, ".config", "thurcast", "onboarding.json");
        const savedStep = () => (existsSync(progressFile) ? JSON.parse(readFileSync(progressFile, "utf8")) : undefined);
        for (let i = 0; savedStep()?.step !== "project" && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(savedStep(), { step: "project", skipped: ["harness"] });
        await browser.evaluate("document.querySelector('[data-goto=\"done\"]').click()");
        await browser.until(shown("No project yet"), "the last step without a project");
        assert.deepEqual(
          await browser.evaluate("[...document.querySelectorAll('#wizard .btn.approve')].map((b) => b.textContent)"),
          ["Create a project"],
        );
        await browser.evaluate("document.querySelector('.wizard-actions [data-goto=\"project\"]').click()");
        await browser.until(`document.querySelector('[name="name"]')`, "the project form again");
        for (let i = 0; savedStep()?.step !== "project" && i < 100; i++) await later(50);
        await browser.open(`${base}/welcome`, `document.querySelector('[name="name"]')`);
        assert.ok(await browser.evaluate<boolean>(shown("skipped")), "a reload resumes at the saved step");

        await fill("name", "Lantern Grove");
        assert.equal(await browser.evaluate<string>(`document.querySelector('[name="id"]').value`), "lantern-grove");
        await fill("store", join(root, "synced", "lantern-grove"));
        assert.ok(await fitsTheWidth(), "the project step fits the width");
        assert.deepEqual(await smallTargets(), []);
        await snapshot(viewport, "3-project");
        await click('.wizard-form [type="submit"]');
        await browser.until(
          `location.pathname === "/p/lantern-grove/ideas" && document.querySelector(".start-steps")`,
          "Ideas of the new project",
        );
        await browser.evaluate("document.querySelector('#idea-text').focus()");
        await browser.type("A lamp on a mooring post");
        await browser.evaluate("document.querySelector('#idea-save').click()");
        await browser.until("document.querySelector('.idea-card')", "the first idea, saved with the launch token");
        await snapshot(viewport, "4-ideas");

        const config = JSON.parse(readFileSync(join(home, ".config", "thurcast", "dashboard.json"), "utf8"));
        assert.deepEqual(config.projects, [
          {
            id: "lantern-grove",
            name: "Lantern Grove",
            profile: "generic",
            store: join(root, "synced", "lantern-grove"),
          },
        ]);
        await browser.open(`${base}/p/lantern-grove/settings#project`, `document.querySelector("[data-wizard]")`);
        await click("[data-wizard]");
        await browser.until(
          `location.pathname === "/welcome" && ${shown("Set up Thurcast")}`,
          "the wizard from Settings",
        );
        assert.ok(
          await browser.evaluate<boolean>(
            `document.querySelector('[aria-current="step"]')?.textContent.includes("Done")`,
          ),
        );
        assert.ok(await browser.evaluate<boolean>(shown("GPU rentals stay off")));
      } finally {
        server.kill("SIGKILL");
        rmSync(root, { recursive: true, force: true });
      }
    });
});
