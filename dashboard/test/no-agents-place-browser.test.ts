import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "secret-for-the-menu-tests";
const GONE_LINE = "The Agents page is gone. Talk to your agent in its own program.";
const PLACES: [string, string][] = [
  ["Ideas", "/ideas"],
  ["Pipeline", "/pipeline"],
  ["Review", "/review"],
  ["Assets", "/assets"],
  ["Activity", "/activity"],
  ["Settings", "/settings"],
];
const OLD_ADDRESSES = ["/agents", "/agents?task=qa-pass", "/agents?tab=capabilities", "/fleet", "/capabilities"];
const SIZES = VIEWPORTS.filter(({ name }) => ["desktop", "phone-360", "phone-390"].includes(name));
const PHONES = VIEWPORTS.filter(({ touch }) => touch);

let root: string;
let dashboard: RunningDashboard;

function configOfAnEarlierRelease() {
  root = tempDir("dashboard-no-agents");
  const world = makeWorld();
  const steps = [stage("concept", { gate: "owner" })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket"], steps)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  const fleet = join(root, "fleet");
  writeFileSync(fleet, `#!/bin/sh\necho "$*" >> '${join(root, "fleet.log")}'\necho '[]'\n`);
  chmodSync(fleet, 0o755);
  writeFileSync(join(root, "secret"), SECRET);
  const config = join(root, "dashboard.json");
  writeFileSync(
    config,
    JSON.stringify({
      projects: [{ id: "demo", name: "Harbor Lantern Workshop Annex", store: world.store }],
      fleet: {
        command: [fleet],
        labels: { step: "example/step" },
        orchestration: true,
        terminal_view: true,
        terminal_input: true,
        spawn: { workspace: ["git+https://example.test/tools.git"] },
        access: { secret_file: join(root, "secret") },
      },
    }),
  );
  return config;
}

before(async () => {
  dashboard = await startDashboard(["--config", configOfAnEarlierRelease()]);
});

after(() => {
  dashboard?.server.kill();
});

test("no route reads, starts, steers or watches an agent session, whatever an old config switches on", async () => {
  const headers = {
    "content-type": "application/json",
    origin: dashboard.base,
    "x-thurcast-fleet": "1",
    "x-thurcast-secret": SECRET,
  };
  const reads = ["", "/templates", "/terminal?task=qa-pass"];
  const writes = ["send", "pause", "wake", "start", "dispatch", "cancel", "terminal/input"];
  for (const path of reads)
    assert.equal((await fetch(`${dashboard.base}/p/demo/api/fleet${path}`, { headers })).status, 404, path);
  for (const action of writes) {
    const answer = await fetch(`${dashboard.base}/p/demo/api/fleet/${action}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ task: "qa-pass", text: "hello", template: "stage-fixer", id: "x", input: "x" }),
    });
    assert.equal(answer.status, 405, action);
  }
  const switched = await fetch(`${dashboard.base}/p/demo/api/settings/fleet`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "terminal_view", on: true }),
  });
  assert.equal(switched.status, 404);
  for (const path of ["/api/home", "/api/workflow/graph", "/api/summary"])
    assert.equal((await fetch(`${dashboard.base}/p/demo${path}`)).status, 200, path);
  assert.equal(existsSync(join(root, "fleet.log")), false, "the dashboard never runs the fleet command");
});

describe("the interface without the Agents place", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;

  before(async () => {
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
  });

  for (const size of SIZES)
    test(`${size.name}: every place opens, and the menu holds six labelled entries without Agents`, async () => {
      await browser.viewport(size);
      for (const [label, path] of PLACES) {
        await browser.open(
          page(path),
          `document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(label)}`,
        );
        const menu = await browser.evaluate<{ label: string; shown: boolean }[]>(
          `[...document.querySelectorAll('#side .side-nav a')].map((a) => {
            const text = a.querySelector('.nav-label');
            const r = text.getBoundingClientRect();
            return { label: text.textContent, shown: r.width > 10 && r.height > 8 && r.left >= 0 && r.right <= innerWidth && getComputedStyle(text).clipPath === "none" };
          })`,
        );
        assert.deepEqual(
          menu,
          PLACES.map(([entry]) => ({ label: entry, shown: true })),
          path,
        );
        assert.deepEqual(
          await browser.evaluate<string[]>(
            `[...document.querySelectorAll('a[href]')].map((a) => new URL(a.href).pathname).filter((p) => /\\/(agents|fleet|capabilities)$/.test(p))`,
          ),
          [],
          `${path} links to the page that is gone`,
        );
      }
    });

  for (const size of SIZES)
    test(`${size.name}: an old address of the page opens Pipeline with one short line`, async () => {
      await browser.viewport(size);
      for (const path of OLD_ADDRESSES) {
        await browser.open(page(path), "document.querySelector('main h1')?.textContent.trim() === 'Pipeline'");
        await browser.until(
          `[...document.querySelectorAll('#toasts .toast')].some((t) => t.textContent.trim() === ${JSON.stringify(GONE_LINE)})`,
          `${path} to say where the page went`,
        );
        assert.equal(await browser.evaluate("location.pathname + location.search"), "/p/demo/pipeline", path);
      }
    });

  test("what limits an agent has a settings page of its own, also from its old address", async () => {
    await browser.viewport(SIZES[0] as (typeof SIZES)[number]);
    await browser.open(page("/settings/agents"), "document.querySelector('.access-page .access-facts')");
    assert.equal(await browser.evaluate("location.pathname"), "/p/demo/settings/access");
    const shown = await browser.evaluate<{ heading: string; facts: string[]; switches: number }>(`({
      heading: document.querySelector('.access-page h2').textContent.trim(),
      facts: [...document.querySelectorAll('.access-facts dt')].map((e) => e.textContent),
      switches: document.querySelectorAll('.access-page [role="switch"]').length,
    })`);
    assert.deepEqual(shown, {
      heading: "Access and limits",
      facts: ["Who may act", "Renting", "Agent cap", "Audit"],
      switches: 0,
    });
  });

  test("a browser that keeps the dashboard secret forgets it from that page", async () => {
    const button = `document.querySelector('.access-page [data-action="secret-forget"]')`;
    await browser.open(page("/settings/access"), "document.querySelector('.access-page')");
    assert.equal(await browser.evaluate(`${button} === null`), true, "nothing to forget");
    await browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", "kept")`);
    await browser.open(page("/settings/access"), button);
    await browser.evaluate(`${button}.click()`);
    await browser.until(`${button} === null`, "the button to go");
    assert.equal(await browser.evaluate(`localStorage.getItem("thurcast-fleet-secret")`), null);
  });

  test("a refused secret kept by the previous release is dropped, asked again, and kept for one tab when unticked", async () => {
    const dialog = `document.querySelector("dialog.fleet-dialog[open]")`;
    const rentals = `document.querySelector('[data-action="settings-rentals"]')`;
    await browser.open(page("/settings/rental"), rentals);
    await browser.evaluate(`localStorage.setItem("assetsmith-fleet-secret", "wrong")`);
    await browser.evaluate(`${rentals}.click()`);
    await browser.until(dialog, "the confirmation");
    await browser.evaluate(`${dialog}.querySelector('[value="ok"]').click()`);
    await browser.until(
      `${dialog}?.textContent.includes("That secret was not accepted")`,
      "the secret to be asked again",
    );
    await browser.evaluate(`(() => {
      const form = ${dialog}.querySelector("form");
      form.elements.secret.value = ${JSON.stringify(SECRET)};
      form.elements.keep.checked = false;
      form.querySelector('[value="ok"]').click();
    })()`);
    await browser.until(`${rentals}.getAttribute("aria-checked") === "true"`, "renting to be on");
    assert.deepEqual(
      await browser.evaluate(
        `[localStorage.getItem("assetsmith-fleet-secret"), localStorage.getItem("thurcast-fleet-secret"), sessionStorage.getItem("thurcast-fleet-secret")]`,
      ),
      [null, null, SECRET],
    );
  });

  test("with no fleet block the access page says that nobody can change a setting", async () => {
    const config = join(tempDir("dashboard-no-fleet"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: makeWorld().store }] }));
    const bare = await startDashboard(["--config", config]);
    try {
      await browser.open(`${bare.base}/p/demo/settings/access`, "document.querySelector('.access-facts dd')");
      assert.match(
        await browser.evaluate<string>("document.querySelector('.access-facts dd').textContent"),
        /no setting can be changed on the page until fleet\.access is set/,
      );
    } finally {
      bare.server.kill();
    }
  });

  for (const phone of PHONES)
    test(`${phone.name}: the machine button sits whole in the top bar, beside the project and over nothing`, async () => {
      await browser.viewport(phone);
      await browser.open(page("/pipeline"), "document.querySelector('#bar .machine-pulse')");
      await browser.evaluate(`(() => {
        const pulse = document.querySelector('#bar .machine-pulse');
        pulse.classList.add('has-forgotten');
        pulse.querySelector('span').textContent = '12 forgotten';
      })()`);
      const seen = await browser.evaluate<{ shown: number; whole: boolean; inBar: boolean; clear: boolean }>(`(() => {
        const shown = [...document.querySelectorAll('.machine-pulse')].filter((e) => e.checkVisibility());
        const r = shown[0].getBoundingClientRect();
        const bar = document.querySelector('#bar').getBoundingClientRect();
        const project = document.querySelector('#bar .switcher').getBoundingClientRect();
        return {
          shown: shown.length,
          whole: r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
          inBar: r.top >= bar.top && r.bottom <= bar.bottom,
          clear: project.right <= r.left,
        };
      })()`);
      assert.deepEqual(seen, { shown: 1, whole: true, inBar: true, clear: true });
    });
});
