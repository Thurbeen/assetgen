import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "fixture-secret-for-rental";
const ROWS = "document.querySelector('.rental-page [data-account]')";

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("the GPU rental page, in a browser", { skip: chromium ? false : "no Chromium found" }, () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  const door = async (tab: string) => {
    await browser.evaluate(
      `[...document.querySelectorAll('.pf-doors [data-action="capability-door"]')].find((b) => b.textContent.trim() === ${JSON.stringify(tab)}).click()`,
    );
    await browser.until(
      `document.querySelector('.pf-doors [data-action="capability-door"][aria-pressed="true"]')?.textContent.trim() === ${JSON.stringify(tab)}`,
      `the ${tab} door`,
    );
    return browser.evaluate<string>(`document.querySelector('.pf-doors pre').textContent`);
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-rental-page-"));
    store = makeWorld().store;
    writeJson(join(store, "_pipeline", "settings.json"), {
      version: 3,
      rentals: {
        ceiling: 50,
        accounts: [
          { id: "studio", provider: "runpod", label: "Studio", enabled: true, ceiling: 30 },
          { id: "spare", provider: "runpod", label: "Spare", enabled: false },
        ],
        order: ["studio", "spare"],
      },
    });
    const config = join(root, "config", "dashboard.json");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "orchard", name: "Orchard", store }],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: {
        PATH: process.env.PATH ?? "",
        XDG_STATE_HOME: join(root, "state"),
        THURCAST_SECRET_TOOL: "/nonexistent/secret-tool",
        RUNPOD_API_KEY: "fixture-key",
      },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as Viewport);
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
    });
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("/settings/rental opens its own page and shows its accounts, file, command and route", async () => {
    await browser.open(`${base}/p/orchard/settings/rental`, ROWS);
    const shown = await browser.evaluate<{ title: string; current: string; heading: string; rows: string[] }>(`({
      title: document.title,
      current: document.querySelector('.settings-nav [aria-current="page"]')?.getAttribute('href') ?? '',
      heading: document.querySelector('.pf-page h2')?.textContent ?? '',
      rows: [...document.querySelectorAll('[data-account]')].map((row) => row.dataset.account),
    })`);
    assert.match(shown.title, /^GPU rental · /);
    assert.equal(shown.current, "/p/orchard/settings/rental");
    assert.equal(shown.heading, "GPU rental");
    assert.deepEqual(shown.rows, ["studio", "spare"]);
    assert.ok((await door("File")).includes(join(store, "_pipeline", "settings.json")));
    assert.match(await door("File"), /"order": \["studio","spare"\]/);
    assert.match(await door("CLI"), /thurcast rental account test spare/);
    assert.match(await door("API"), /POST \/p\/orchard\/api\/settings\/rental\/accounts/);
    const unnamed = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('[data-account] [role="switch"], [data-account] summary')].filter((el) => !el.getAttribute('aria-label')?.trim()).map((el) => el.outerHTML.slice(0, 60))`,
    );
    assert.deepEqual(unnamed, [], "every control names its account");
  });

  test("the store ceiling shows what is set and is changed on the page", async () => {
    await browser.open(`${base}/p/orchard/settings/rental`, ROWS);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.rental-spend').textContent`),
      /of a \$50\.00 ceiling/,
    );
    await browser.evaluate(`document.querySelector('.rental-spend [data-action="rental-store-ceiling"]').click()`);
    await browser.until(`document.querySelector('dialog[open] input[name="ceiling"]')`, "the ceiling field");
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('dialog[open] input[name="ceiling"]').value`),
      "50",
    );
    await browser.evaluate(`document.querySelector('dialog[open] input[name="ceiling"]').value = "75"`);
    await browser.confirm("the store ceiling");
    await browser.until(
      `document.querySelector('.rental-spend')?.textContent.includes('of a $75.00 ceiling')`,
      "the new ceiling on the page",
    );
    const saved = JSON.parse(readFileSync(join(store, "_pipeline", "settings.json"), "utf8"));
    assert.equal(saved.rentals.ceiling, 75);
  });

  test("a ceiling with more than two decimals, set outside the page, saves unchanged from the dialog", async () => {
    const file = join(store, "_pipeline", "settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    writeJson(file, { ...settings, rentals: { ...settings.rentals, ceiling: 12.345 } });
    await browser.open(`${base}/p/orchard/settings/rental`, ROWS);
    await browser.evaluate(`document.querySelector('.rental-spend [data-action="rental-store-ceiling"]').click()`);
    await browser.until(`document.querySelector('dialog[open] input[name="ceiling"]')`, "the ceiling field");
    await browser.confirm("the store ceiling");
    await browser.until(`/Ceiling saved/.test(document.getElementById('toasts').textContent)`, "the saved toast");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).rentals.ceiling, 12.345);
  });

  test("a ceiling that is not an amount above 0 is refused in the dialog and the saved one stays", async () => {
    const saved = () => JSON.parse(readFileSync(join(store, "_pipeline", "settings.json"), "utf8")).rentals.ceiling;
    const before = saved();
    for (const typed of ["1e", "0"]) {
      await browser.open(`${base}/p/orchard/settings/rental`, ROWS);
      await browser.evaluate(`document.querySelector('.rental-spend [data-action="rental-store-ceiling"]').click()`);
      await browser.until(`document.querySelector('dialog[open] input[name="ceiling"]')`, "the ceiling field");
      await browser.evaluate(`(() => {
        const input = document.querySelector('dialog[open] input[name="ceiling"]');
        input.value = "";
        input.focus();
      })()`);
      await browser.type(typed);
      await browser.confirm("the store ceiling");
      assert.equal(
        await browser.evaluate<boolean>(
          `Boolean(document.querySelector('dialog[open] input[name="ceiling"]:invalid'))`,
        ),
        true,
        `${typed} is refused in the dialog`,
      );
      await browser.evaluate(`document.querySelector('dialog[open] button[value="cancel"]').click()`);
      assert.equal(saved(), before, typed);
    }
  });

  test("All fields names the account a rented stage would ask", async () => {
    await browser.open(`${base}/p/orchard/settings/pipeline?tab=fields`, "document.querySelector('.pf-row')");
    await browser.evaluate(`(() => {
      const place = document.querySelector('.pf-row [data-pick-field="place"]');
      place.value = "rented-gpu";
      place.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await browser.until(
      `document.querySelector('.pf-row')?.textContent.includes('It would ask the account studio')`,
      "the asked account in the first row",
    );
  });

  test("on a phone the page fits the screen", async () => {
    await browser.viewport(VIEWPORTS.find((v) => v.name === "phone-390") as Viewport);
    try {
      await browser.open(`${base}/p/orchard/settings/rental`, ROWS);
      const wide = await browser.evaluate<number>("document.documentElement.scrollWidth - innerWidth");
      assert.ok(wide <= 0, `the page is ${wide}px wider than the screen`);
    } finally {
      await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as Viewport);
    }
  });
});
