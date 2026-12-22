import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder } from "../../core/test/mesh/shapes.ts";
import { fakeKeychain } from "../../core/test/rental/support.ts";
import { addBatch, batch, cli, makeWorld, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "fixture-secret-for-the-settings-look";
const DIALOG = `document.querySelector("dialog.fleet-dialog[open]")`;
const SIZES = ["desktop", "phone-360"] as const;
const viewport = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;

const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && !e.closest("details:not([open]) > :not(summary)"); }`;
const CORAL = `(() => {
  const visible = ${VISIBLE};
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  const coral = [...document.querySelectorAll(".settings-content *")].filter(visible).filter(wears);
  return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e)))
    .map((e) => (e.matches("a, button, summary, input") ? "control " : "") + e.textContent.trim());
})()`;
const HEADING_ROW = (control: string) => `(() => {
  const h2 = document.querySelector('.settings-content h2');
  const control = document.querySelector(${JSON.stringify(control)});
  if (!h2 || !control) return "missing " + (h2 ? ${JSON.stringify(control)} : "h2");
  const a = h2.getBoundingClientRect();
  const b = control.getBoundingClientRect();
  return b.top < a.bottom && b.bottom > a.top && b.left > a.left ? "one row" : "h2 " + Math.round(a.top) + "-" + Math.round(a.bottom) + ", control " + Math.round(b.top) + "-" + Math.round(b.bottom);
})()`;
const SHOWN = (selector: string) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].filter(${VISIBLE}).map((e) => e.getAttribute("aria-label") || e.textContent.trim())`;

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("Style, GPU rental and Projects and storage: read first, edit on request", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  const cleanups: (() => void)[] = [];

  const settingsFile = () => join(store, "_pipeline", "settings.json");
  const rentals = () =>
    (
      JSON.parse(readFileSync(settingsFile(), "utf8")) as {
        rentals: { order: string[]; accounts: { id: string; enabled: boolean }[] };
      }
    ).rentals;
  const open = async (page: string) =>
    browser.open(`${base}/p/orchard/settings/${page}`, `document.querySelector('.settings-content h2')`);
  const menuOf = async (account: string, item: string) => {
    await browser.evaluate(`(() => {
      const menu = document.querySelector('[data-account="${account}"] details.row-menu');
      menu.open = true;
      const item = [...menu.querySelectorAll('button')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(item)}));
      item.focus();
      item.click();
    })()`);
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-look-"));
    const world = makeWorld();
    store = world.store;
    const front = join(scratchFolder(), "front.png");
    writeFileSync(front, markedPng(48, 48));
    const assets = ["lamp_post", "crate_small"].map((id) => ({
      id,
      kind: "prop",
      params: { concept: { copies: { "concept.png": front } } },
    }));
    const stages = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, stages)).code, 0);
    assert.equal(cli(world, "run").code, 0);
    writeJson(settingsFile(), {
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
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [
        {
          id: "orchard",
          name: "Orchard Hill",
          store,
          palette: {
            colours: [
              { role: "Base", name: "ink black", hex: "#0b0a0d" },
              { role: "Base", name: "moss", hex: "#4a6b3a" },
            ],
            accents: [{ name: "signal orange", hex: "#ff5a1f" }],
            assign: "crc32",
            proposals: "_pipeline/palette-proposals.json",
          },
        },
        { id: "default", name: "Meadow", store: makeWorld().store },
      ],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") };
    fakeKeychain({ after: (cleanup) => cleanups.push(cleanup) }, env);
    ({ server, base } = await startDashboard(["--config", config], { env }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/orchard/settings/rental`, "document.body");
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
    for (const cleanup of cleanups) cleanup();
  });

  for (const size of SIZES)
    test(`GPU rental at rest shows the renting switch, the ceiling and each account's enabled switch, and no form, ${size}`, async () => {
      await browser.viewport(viewport(size));
      try {
        await open("rental");
        await browser.until(`document.querySelector('[data-account="spare"]')`, "the accounts");
        const shown = await browser.evaluate<{
          switches: [string, string][];
          ceiling: string;
          fields: string[];
          wide: number;
        }>(`({
          switches: [...document.querySelectorAll('.settings-content [role="switch"]')].filter(${VISIBLE}).map((s) => [s.getAttribute("aria-label"), s.getAttribute("aria-checked")]),
          ceiling: document.querySelector('.rental-spend')?.textContent ?? "",
          fields: ${SHOWN(".settings-content input, .settings-content select, .settings-content textarea, .settings-content form")},
          wide: document.documentElement.scrollWidth - innerWidth,
        })`);
        assert.deepEqual(shown.switches, [
          ["Renting", "false"],
          ["Studio enabled", "true"],
          ["Spare enabled", "false"],
        ]);
        assert.match(shown.ceiling, /\$50\.00/);
        assert.deepEqual(shown.fields, [], "no account form at rest");
        assert.ok(shown.wide <= 0, `the page is ${shown.wide}px wider than the screen`);
        assert.deepEqual(
          await browser.evaluate<string[]>(CORAL),
          ["control Change the ceiling"],
          "Change the ceiling is the one coral control",
        );
        assert.equal(await browser.evaluate<string>(HEADING_ROW('[role="switch"][aria-label="Renting"]')), "one row");
      } finally {
        await browser.viewport(viewport("desktop"));
      }
    });

  test("Add an account opens its form on demand and writes the account to the store", async () => {
    await open("rental");
    await browser.evaluate(
      `[...document.querySelectorAll('.settings-content button')].find((b) => b.textContent.trim() === "Add an account").click()`,
    );
    await browser.until(`${DIALOG}?.querySelector('input[name="id"]')`, "the account form");
    await browser.evaluate(`(() => {
      const form = ${DIALOG}.querySelector('form');
      form.elements.namedItem("id").value = "night";
      form.elements.namedItem("label").value = "Night";
    })()`);
    await browser.confirm("the new account");
    await browser.until(`document.querySelector('[data-account="night"]')`, "the new account row");
    assert.deepEqual(rentals().order, ["studio", "spare", "night"]);
  });

  test("a key is pasted in a dialog opened from the account's menu", async () => {
    await open("rental");
    await menuOf("spare", "Paste a key");
    await browser.until(`${DIALOG}?.querySelector('input[type="password"]')`, "the key dialog");
    await browser.evaluate(`${DIALOG}.querySelector('button[value="cancel"], button:not([value="ok"])').click()`);
  });

  test("an account's enabled switch turns it off in the store", async () => {
    await open("rental");
    await browser.evaluate(`document.querySelector('[role="switch"][aria-label="Studio enabled"]').click()`);
    await browser.until(
      `document.querySelector('[role="switch"][aria-label="Studio enabled"]')?.getAttribute("aria-checked") === "false"`,
      "the switch to show off",
    );
    assert.equal(rentals().accounts.find((a) => a.id === "studio")?.enabled, false);
  });

  test("Ask earlier and Ask later keep the focus on the account that moved", async () => {
    await open("rental");
    await menuOf("spare", "Ask earlier");
    await browser.until(`document.querySelector('[data-account]')?.dataset.account === "spare"`, "spare asked first");
    await browser.until(
      `document.activeElement?.closest('[data-account]')?.dataset.account === "spare"`,
      "the focus back on spare",
    );
    await menuOf("spare", "Ask later");
    await browser.until(`document.querySelector('[data-account]')?.dataset.account === "studio"`, "studio first again");
    await browser.until(
      `document.activeElement?.closest('[data-account]')?.dataset.account === "spare"`,
      "the focus back on spare",
    );
    assert.deepEqual(rentals().order, ["studio", "spare", "night"]);
  });

  test("removing an account goes through its named row menu", async () => {
    await open("rental");
    const label = await browser.evaluate<string>(
      `document.querySelector('[data-account="night"] details.row-menu > summary').getAttribute("aria-label")`,
    );
    assert.match(label, /^More for Night: .*remove/);
    await menuOf("night", "Remove Night");
    await browser.confirm("the removal");
    await browser.until(`!document.querySelector('[data-account="night"]')`, "the row to go");
    assert.deepEqual(rentals().order, ["studio", "spare"]);
  });

  for (const size of SIZES)
    test(`Style shows its palette, accents, profile and views with pictures, and no picker at rest, ${size}`, async () => {
      await browser.viewport(viewport(size));
      try {
        await open("style");
        await browser.until(
          `document.querySelector('.style-views img') && document.querySelector('[data-action="style-propose"]')`,
          "the pictures and Propose a change",
        );
        const shown = await browser.evaluate<{ colours: number; accents: number; pickers: number; kinds: string }>(`({
          colours: document.querySelectorAll('.style-palette [data-swatch="colour"]').length,
          accents: document.querySelectorAll('.style-palette [data-swatch="accent"]').length,
          pickers: ${SHOWN('input[type="color"]')}.length,
          kinds: document.querySelector('.style-views')?.textContent ?? "",
        })`);
        assert.deepEqual(
          { ...shown, kinds: /prop/.test(shown.kinds) },
          { colours: 2, accents: 1, pickers: 0, kinds: true },
        );
        assert.deepEqual(await browser.evaluate<string[]>(CORAL), ["control Propose a change"]);
        assert.equal(await browser.evaluate<string>(HEADING_ROW('[data-action="style-propose"]')), "one row");
        assert.ok((await browser.evaluate<number>("document.documentElement.scrollWidth - innerWidth")) <= 0);
      } finally {
        await browser.viewport(viewport("desktop"));
      }
    });

  test("Edit palette shows the pickers, and Propose a change opens them", async () => {
    await open("style");
    await browser.until(`document.querySelector('[data-action="style-propose"]')`, "Propose a change");
    await browser.evaluate(`document.querySelector('[data-action="style-propose"]').click()`);
    await browser.until(`${SHOWN('input[type="color"]')}.length > 0`, "the pickers");
  });

  for (const size of SIZES)
    test(`Projects and storage shows each project with its mark, folders and pictures, and the folder change behind Edit, ${size}`, async () => {
      await browser.viewport(viewport(size));
      try {
        await open("projects");
        await browser.until(`document.querySelector('.project-row img')`, "the pictures of a project");
        const shown = await browser.evaluate<{ rows: [string, string, boolean][]; changes: string[] }>(`({
          rows: [...document.querySelectorAll('.project-row')].map((r) => [r.querySelector('.project-mark')?.textContent.trim() ?? "", r.querySelector('b')?.textContent.trim() ?? "", r.textContent.includes(${JSON.stringify(store)})]),
          changes: ${SHOWN('[data-action="settings-root"]')},
        })`);
        assert.deepEqual(shown.rows, [
          ["OH", "Orchard Hill", true],
          ["M", "Meadow", false],
        ]);
        assert.deepEqual(shown.changes, [], "no folder change at rest");
        assert.match(
          (await browser.evaluate<string[]>(SHOWN('.project-row[data-project="default"] .pf-warn'))).join(""),
          /real project id/,
          "the placeholder id warning shows at rest",
        );
        assert.deepEqual(await browser.evaluate<string[]>(CORAL), ["control New project"]);
        assert.equal(await browser.evaluate<string>(HEADING_ROW(".settings-content a[data-wizard]")), "one row");
        assert.ok((await browser.evaluate<number>("document.documentElement.scrollWidth - innerWidth")) <= 0);
        await browser.evaluate(
          `document.querySelector('.project-row[data-project="orchard"] details > summary').click()`,
        );
        assert.deepEqual(
          await browser.evaluate<string[]>(
            `[...document.querySelectorAll('[data-action="settings-root"]')].filter(${VISIBLE}).map((b) => b.dataset.field)`,
          ),
          ["store", "bulk"],
        );
      } finally {
        await browser.viewport(viewport("desktop"));
      }
    });
});
