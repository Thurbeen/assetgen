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
const viewport = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const MENU = ["Style", "GPU rental", "Projects and storage", "Access and limits"];
const MENU_PATHS = ["/settings/style", "/settings/rental", "/settings/projects", "/settings/access"];
const SECRET = "fixture-secret-for-settings-pages";
const VISIBLE_DIALOG = `document.querySelector("dialog.fleet-dialog[open]")`;
const CORAL = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && r.bottom > 0 && r.top < innerHeight; };
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  const coral = [...document.querySelectorAll("body *")].filter(visible).filter(wears);
  return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e)))
    .map((e) => (e.matches("a, button, summary, input") ? "control " : "") + e.tagName + " " + e.textContent.trim().slice(0, 30));
})()`;

describe("Settings in four pages, in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  let config: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-pages-"));
    store = makeWorld().store;
    writeJson(join(store, "_pipeline", "settings.json"), {
      version: 3,
      rentals: {
        ceiling: 50,
        accounts: [{ id: "spare", provider: "runpod", label: "Spare", enabled: false }],
        order: ["spare"],
      },
    });
    config = join(root, "config", "dashboard.json");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "orchard", name: "Orchard", store }],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(viewport("desktop"));
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the settings menu lists four pages, each at its own address", async () => {
    await browser.open(`${base}/p/orchard/settings`, `document.querySelector('.settings-nav [aria-current="page"]')`);
    const shown = await browser.evaluate<{ labels: string[]; hrefs: string[]; current: string; path: string }>(`({
      labels: [...document.querySelectorAll('.settings-nav a')].map((a) => a.textContent.trim()),
      hrefs: [...document.querySelectorAll('.settings-nav a')].map((a) => a.getAttribute('href')),
      current: document.querySelector('.settings-nav [aria-current="page"]').textContent.trim(),
      path: location.pathname,
    })`);
    assert.deepEqual(shown.labels, MENU);
    assert.deepEqual(
      shown.hrefs,
      MENU_PATHS.map((path) => `/p/orchard${path}`),
    );
    assert.equal(shown.current, "Style");
    assert.equal(shown.path, "/p/orchard/settings/style");
  });

  test("Projects and storage shows the project's folders, each with its Change button", async () => {
    await browser.open(`${base}/p/orchard/settings/projects`, `document.querySelector('.project-folders .roots-path')`);
    const facts = await browser.evaluate<{ store: string; buttons: string[]; heading: string }>(`({
      store: document.querySelector('.project-folders .roots-path')?.textContent ?? '',
      buttons: [...document.querySelectorAll('[data-action="settings-root"]')].map((b) => b.dataset.field),
      heading: document.querySelector('.pf-page h2')?.textContent ?? '',
    })`);
    assert.deepEqual(facts, { store, buttons: ["store", "bulk", "bulkRoot"], heading: "Projects and storage" });
  });

  test("Projects and storage changes the default bulk root", async () => {
    const bulkRoot = join(root, "bulk-root");
    await browser.open(`${base}/p/orchard/settings/projects`, `document.querySelector('[data-field="bulkRoot"]')`);
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.evaluate(`document.querySelector('details.bulk-root > summary').click()`);
    await browser.evaluate(`document.querySelector('[data-action="settings-root"][data-field="bulkRoot"]').click()`);
    await browser.until(`${VISIBLE_DIALOG}?.querySelector('input[name="path"]')`, "the folder dialog");
    await browser.evaluate(`${VISIBLE_DIALOG}.querySelector('input[name="path"]').value = ${JSON.stringify(bulkRoot)}`);
    await browser.confirm("the folder check");
    await browser.until(
      `document.querySelector('dialog[open]')?.textContent.includes("Save the default bulk root")`,
      "the save dialog",
    );
    await browser.confirm("the save");
    await browser.until(
      `document.querySelector('.bulk-root')?.textContent.includes(${JSON.stringify(bulkRoot)})`,
      "the new bulk root on the page",
    );
    assert.ok(
      await browser.evaluate<boolean>(`document.querySelector('details.bulk-root').open`),
      "the fold stays open",
    );
    assert.equal(JSON.parse(readFileSync(config, "utf8")).bulk_root, bulkRoot);
  });

  test("Projects and storage says the folders could not be read when /api/settings fails", async () => {
    const { identifier } = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const realFetch = window.fetch; window.fetch = (input, init) => String(input).endsWith("/api/settings") ? Promise.resolve(new Response(JSON.stringify({ error: "the dashboard config cannot be read" }), { status: 500 })) : realFetch(input, init);`,
    })) as { identifier: string };
    try {
      await browser.open(`${base}/p/orchard/settings/projects`, `document.querySelector('.pf-facts')`);
      await browser.until(
        `document.querySelector('.pf-facts')?.textContent.includes("could not be read")`,
        "the storage error state",
      );
      assert.match(
        await browser.evaluate<string>(`document.querySelector('.pf-facts').textContent`),
        /the dashboard config cannot be read/,
      );
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("removing a rental account goes through its named row menu", async () => {
    await browser.open(
      `${base}/p/orchard/settings/rental`,
      `document.querySelector('.rental-account[data-account="spare"]')`,
    );
    const menu = await browser.evaluate<{ label: string; actions: string[]; loose: string[] }>(`(() => {
      const row = document.querySelector('.rental-account[data-account="spare"]');
      const details = row.querySelector('[data-action="rental-remove"]').closest('details.row-menu');
      return {
        label: details?.querySelector('summary').getAttribute('aria-label') ?? '',
        actions: [...(details?.querySelectorAll('[data-action]') ?? [])].map((b) => b.dataset.action),
        loose: [...row.querySelectorAll('[data-action="rental-remove"]')].filter((b) => !b.closest('details.row-menu')).map((b) => b.outerHTML.slice(0, 60)),
      };
    })()`);
    assert.match(menu.label, /^More for Spare: .*remove/);
    assert.ok(menu.actions.includes("rental-remove"), JSON.stringify(menu));
    assert.deepEqual(menu.loose, []);
    const open = await browser.evaluate<string[]>(`(() => {
      const details = document.querySelector('.rental-account[data-account="spare"] details.row-menu');
      details.open = true;
      return [...details.querySelectorAll('.row-menu-list button')].filter((b) => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !(r.bottom <= innerHeight && b.contains(hit));
      }).map((b) => b.textContent.trim());
    })()`);
    assert.deepEqual(open, [], "every action of the open menu can be clicked");
  });

  test("each settings page holds exactly one coral control at rest", async () => {
    const wrong: string[] = [];
    for (const size of ["desktop", "phone-360"]) {
      await browser.viewport(viewport(size));
      try {
        for (const path of MENU_PATHS) {
          await browser.open(`${base}/p/orchard${path}`, `document.querySelector('.settings-content > *')`);
          await browser.until(`${CORAL}.length === 1`, `${path} to settle`, 3000).catch(() => undefined);
          const coral = await browser.evaluate<string[]>(CORAL);
          if (coral.length !== 1 || !coral[0].startsWith("control "))
            wrong.push(`${size} ${path}: [${coral.join(" | ")}]`);
        }
      } finally {
        await browser.viewport(viewport("desktop"));
      }
    }
    assert.deepEqual(wrong, []);
  });

  test("on a phone the menu is whole, and the page starts on the first screen", async () => {
    await browser.viewport(viewport("phone-360"));
    try {
      for (const path of ["/settings/style", "/settings/projects"]) {
        await browser.open(
          `${base}/p/orchard${path}`,
          `document.querySelector('.settings-nav a') && document.querySelector('.settings-content > *')`,
        );
        const fit = await browser.evaluate<{ clipped: string[]; menuBottom: number; wide: number }>(`(() => {
          const clipped = (el) => {
            const r = el.getBoundingClientRect();
            if (r.left < 0 || r.right > innerWidth) return true;
            for (let p = el.parentElement; p; p = p.parentElement) {
              const s = getComputedStyle(p);
              if (s.overflowX === 'visible') continue;
              const b = p.getBoundingClientRect();
              if (r.left < b.left - 0.5 || r.right > b.right + 0.5) return true;
            }
            return false;
          };
          const tabs = [...document.querySelectorAll('.settings-nav a')];
          return {
            clipped: tabs.filter(clipped).map((a) => a.textContent.trim()),
            menuBottom: document.querySelector('.settings-nav').getBoundingClientRect().bottom,
            wide: document.documentElement.scrollWidth - innerWidth,
          };
        })()`);
        assert.deepEqual(fit.clipped, [], path);
        assert.ok(fit.menuBottom < 780 / 2, `${path}: the menu ends ${fit.menuBottom}px down`);
        assert.ok(fit.wide <= 0, `${path} is ${fit.wide}px wider than the screen`);
      }
    } finally {
      await browser.viewport(viewport("desktop"));
    }
  });

  test("no select cuts its text at 1440x900, on any settings page", async () => {
    await browser.viewport(viewport("desktop"));
    const clipped = `[...document.querySelectorAll('select')].filter((s) => s.offsetParent).flatMap((s) => {
      const ctx = document.createElement('canvas').getContext('2d');
      const style = getComputedStyle(s);
      ctx.font = style.font;
      const text = s.selectedOptions[0]?.textContent ?? '';
      const room = s.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
      return ctx.measureText(text).width > room ? [text] : [];
    })`;
    const cut: string[] = [];
    for (const path of MENU_PATHS) {
      await browser.open(`${base}/p/orchard${path}`, `document.querySelector('.settings-content > *')`);
      cut.push(...(await browser.evaluate<string[]>(clipped)));
    }
    assert.deepEqual(cut, []);
  });

  test("Settings has no second Settings button", async () => {
    await browser.open(`${base}/p/orchard/settings`, `document.querySelector('.settings-nav [aria-current="page"]')`);
    assert.equal(
      await browser.evaluate<number>(
        `[...document.querySelectorAll('main a, main button')].filter((el) => el.textContent.trim() === 'Settings').length`,
      ),
      0,
    );
  });
});
