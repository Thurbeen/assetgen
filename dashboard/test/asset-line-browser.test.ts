import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");
const BOTH = [LAPTOP, PHONE];

const MODEL = "black-forest-labs/FLUX.2-klein-4B@e7b7dc27f91deacad38e78976d1f2b499d76a294";
const COMMENT = "the handle is too thick, and the glass of the lamp should be rounder than it is now";
const PROMPT = `a brass lantern ${"with a thin wire handle ".repeat(12)}`.trim();

type Round = { version?: number; stages: Record<string, { run?: object }> };
type Station = { step: string; name: string; chip: string; beside: string; lines: string[]; missing: string[] };
const STATIONS = `[...document.querySelectorAll('.step-line a[data-stage]')].map((e) => ({
  step: e.dataset.stage,
  name: e.querySelector('b').textContent,
  chip: e.querySelector('.state-chip')?.dataset.state ?? '',
  beside: e.querySelector('.line-beside')?.textContent.trim() ?? '',
  lines: [...e.querySelectorAll('small')].map((s) => s.textContent),
  missing: [...e.querySelectorAll('.not-recorded')].map((s) => s.textContent),
}))`;
const FACTS_READY = "document.querySelector('.step-line a small')";
const MADE = `Object.fromEntries([...document.querySelectorAll('.made-it dt')].map((dt) => [dt.textContent, dt.nextElementSibling.textContent.trim()]))`;
const VERSIONS = "[...document.querySelectorAll('.version-entry a')]";
const CURRENT = `${VERSIONS}.find((a) => a.getAttribute('aria-current') === 'true')?.querySelector('b').textContent`;
const HERO = "decodeURIComponent(document.querySelector('.asset-hero img')?.src ?? '')";
const param = (name: string) => `new URL(location).searchParams.get('${name}')`;
const COMPARING = "document.querySelector('.asset-compare .compare-step')";
const ROUND_NAMES = /\br\d+(-\d+)?\b|\bfinal-\d+\b/i;

describe("Assets: the steps, the versions and a comparison of an opened asset", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;
  let run: (name: string, asset: string, stages: Parameters<typeof batch>[3], more?: object) => void;

  const open = async (viewport: Viewport, query: string, ready: string) => {
    await browser.viewport(viewport);
    await browser.open(`${assets}?${query}`, ready);
  };
  const click = (selector: string) => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const openDetails = () =>
    browser.evaluate(`document.querySelector('[data-action="asset-details"][aria-expanded="false"]')?.click()`);
  const stations = () => browser.evaluate<Station[]>(STATIONS);

  before(async () => {
    const at = emptyProject();
    const folder = scratchFolder();
    const drawing = (name: string, level: number) => writePng(folder, name, 48, 48, () => [level, 120, 60, 255]);
    const glb = await writeGlb(folder, "cube", [cube()]);
    run = (name, asset, stages, more = {}) => {
      answer(at, "batch", "add", fileOf("b.json", batch(at.world, name, [asset], stages, more)));
      answer(at, "batch", "run", name);
    };
    const edit = (asset: string, change: (rounds: Record<string, Round>) => void) => {
      const path = join(at.world.store, asset, "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      change(manifest.rounds);
      writeFileSync(path, JSON.stringify(manifest));
    };
    const twoSteps = (seed: number, level: number) => [
      stage("concept", {
        params: {
          seed,
          prompt: PROMPT,
          model_revision: MODEL,
          copies: { "concept.png": drawing(`front-${seed}`, level) },
        },
      }),
      stage("shape", { needs: ["concept"], gate: "owner", params: { resolution: 1536 } }),
    ];

    run("props-r1", "lantern", twoSteps(1, 60), { title: "Props, first pictures" });
    run("props-r2", "lantern", twoSteps(2, 200), { title: "Props, second pictures", round: "final-2" });
    edit("lantern", (rounds) => {
      Object.assign(rounds["final-2"] as Round, { comment: COMMENT });
    });

    run("old-1", "anvil", [
      stage("picture", {
        params: { model_revision: MODEL, metrics: { seconds: 58 }, copies: { "front.png": drawing("anvil", 90) } },
      }),
    ]);
    edit("anvil", (rounds) => {
      for (const round of Object.values(rounds)) {
        delete round.version;
        for (const record of Object.values(round.stages)) delete record.run;
      }
    });

    const outside = { made: "outside" as const };
    const copies = { "model.glb": glb, "still.png": drawing("still", 150) };
    run("added-1", "teapot", [stage("game", { origin: outside, params: { copies } })]);

    const model = stage("game", { origin: outside, needs: ["picture"], params: { copies: { "model.glb": glb } } });
    const drawn = (seed: number) =>
      stage("picture", { params: { seed, copies: { "front.png": drawing(`bell-${seed}`, seed * 20) } } });
    run("bell-1", "bell", [drawn(8), model]);
    run("bell-2", "bell", [drawn(9)], { round: "r2" });

    const kettle = [stage("picture", { params: { seed: 4 } }), stage("shape", { needs: ["picture"] })];
    run("kettle-1", "kettle", kettle);
    answer(at, "batch", "rerun", "kettle", "shape", "--set", "steps=2");
    answer(at, "batch", "run");

    run("jug-1", "jug", [stage("picture", { params: { seed: 1 } })]);
    run("drum-1", "drum", [stage("picture", { params: { seed: 1 } })]);

    run("horn-1", "horn", [stage("picture", { params: { seed: 1 } }), stage("shape", { needs: ["picture"] })]);
    run("horn-2", "horn", [stage("picture", { params: { seed: 2 } })], { round: "r2" });
    const waiting = batch(at.world, "horn-3", ["horn"], [stage("shape", { params: { seed: 2 } })], { round: "r2" });
    answer(at, "batch", "add", fileOf("b.json", waiting));

    const painted = [stage("picture", { params: { seed: 5 } }), stage("texture", { needs: ["picture"] })];
    run("whistle-1", "whistle", painted);
    for (const seed of [6, 7])
      run(`whistle-${seed}`, "whistle", [stage("picture", { params: { seed } })], { round: `r${seed}` });

    const lamp = (handle: string, ...styles: string[]) =>
      stage("picture", {
        params: {
          seed: 1,
          draws: [{ output: "final.png", prompt: `${PROMPT} and a ${handle} handle`, references: styles }],
        },
      });
    run("lamp-1", "oil-lamp", [lamp("thick iron", "references/a.png", "references/b.png")]);
    run("lamp-2", "oil-lamp", [lamp("folding", "references/a.png", "references/c.png")], { round: "r2" });

    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of BOTH) {
    test(`the steps that ran are a line in their order, each with its three facts, at ${viewport.name}`, async () => {
      await open(viewport, "asset=lantern", FACTS_READY);
      await openDetails();
      const [picture, shape, ...others] = await stations();
      assert.equal(others.length, 0);
      assert.deepEqual([picture?.name, shape?.name], ["Concept", "Shape"]);
      assert.deepEqual([picture?.chip, shape?.chip], ["done", "waiting-for-you"]);
      assert.deepEqual(picture?.lines.slice(0, 2), ["FLUX.2 klein 4B · e7b7dc2", "This computer · CPU"]);
      assert.match(picture?.lines[2] ?? "", /^[\d.]+ s · nothing billed$/);
      assert.equal(shape?.lines[0], "fake 1.0.0");
      const drawn = await browser.evaluate<{
        sideways: boolean;
        above: boolean;
        flat: boolean;
        picture: boolean;
      }>(`(() => {
        const drawer = document.querySelector('.asset-details');
        const [first, second] = [...drawer.querySelectorAll('.step-line li')].map((e) => e.getBoundingClientRect());
        const look = getComputedStyle(drawer.querySelector('.step-line a'));
        return {
          sideways: drawer.scrollWidth > drawer.clientWidth || document.documentElement.scrollWidth > innerWidth,
          above: first.bottom <= second.top && first.left === second.left,
          flat: look.borderTopWidth === '0px' && look.backgroundColor === 'rgba(0, 0, 0, 0)',
          picture: Boolean(drawer.querySelector('.step-line img')),
        };
      })()`);
      assert.deepEqual(drawn, { sideways: false, above: true, flat: true, picture: true });
    });

    test(`picking a step shows what made it, whole, under the line, at ${viewport.name}`, async () => {
      await open(viewport, "asset=lantern", FACTS_READY);
      await openDetails();
      await click('.step-line [data-stage="concept"]');
      await browser.until("document.querySelector('.asset-step[data-step=\"concept\"] .stage-file')", "its files");
      const made = await browser.evaluate<Record<string, string>>(MADE);
      assert.ok(made.Model?.includes(MODEL), made.Model);
      assert.equal(made.Licence, "Apache-2.0");
      assert.ok(made.Settings?.includes(PROMPT), made.Settings);
      assert.equal(made.Seed, "2");
      assert.match(made.Where ?? "", /^This computer · CPU/);
      assert.match(made.Cost ?? "", /^nothing billed/);
      assert.match(made.Started ?? "", /Props, second pictures/);
      assert.equal(made["Answers the comment"], COMMENT);
      assert.ok(
        await browser.evaluate(`(() => {
          const drawer = document.querySelector('.asset-details');
          const line = drawer.querySelector('.step-line').getBoundingClientRect();
          return line.bottom <= drawer.querySelector('.asset-stage').getBoundingClientRect().top && drawer.scrollWidth <= drawer.clientWidth
            && Boolean(drawer.querySelector('[data-action="rerun"]') && drawer.querySelector('[data-action="stage-only"]'));
        })()`),
        "under the line, inside the drawer, with its actions",
      );
    });

    test(`Version 1 changes the picture, the line and the address, and a reload keeps it, at ${viewport.name}`, async () => {
      await open(viewport, "asset=lantern", `${VERSIONS}.length === 2`);
      assert.equal(await browser.evaluate(CURRENT), "Version 2");
      assert.match(await browser.evaluate<string>(HERO), /final-2/);
      await browser.evaluate(`${VERSIONS}[0].click()`);
      const isFirst = `${CURRENT} === 'Version 1' && /\\/r1\\//.test(${HERO}) && ${param("version")} === '1'`;
      await browser.until(isFirst, "Version 1");
      await openDetails();
      await browser.until(FACTS_READY, "the steps of Version 1");
      await click('.step-line [data-stage="concept"]');
      await browser.until(`${MADE}.Seed === '1'`, "the settings of Version 1");
      await browser.open(await browser.evaluate<string>("location.href"), `${FACTS_READY} && ${isFirst}`);
      assert.equal(await browser.evaluate(`${MADE}.Seed`), "1");
      await browser.evaluate(`${VERSIONS}[1].click()`);
      await browser.until(`${CURRENT} === 'Version 2' && /final-2/.test(${HERO})`, "Version 2 again");
    });

    test(`two versions stand side by side, each step under its name with what differs, at ${viewport.name}`, async () => {
      await open(viewport, "asset=lantern", "document.querySelector('.asset-bar .compare-versions')");
      await click(".asset-bar .compare-versions");
      await browser.until(COMPARING, "the comparison");
      const seen = await browser.evaluate<{ tops: number[]; steps: string[][]; sideways: boolean }>(`(() => {
        const text = (e) => e.innerText.replace(/\\s+/g, ' ').trim();
        const heads = [...document.querySelectorAll('.compare-result')].map((e) => e.getBoundingClientRect());
        const page = document.querySelector('.asset-compare');
        return {
          tops: heads.map((r) => Math.round(r.top)),
          steps: [...document.querySelectorAll('.compare-step')].map((s) => [text(s.querySelector('h3')), ...[...s.querySelectorAll('.diff, .same')].map(text)]),
          sideways: page.scrollWidth > page.clientWidth,
        };
      })()`);
      assert.equal(seen.tops.length, 2);
      assert.equal(seen.tops[0], seen.tops[1]);
      assert.equal(seen.sideways, false);
      const [picture, shape] = seen.steps;
      assert.equal(picture?.[0], "Concept");
      assert.ok(picture?.includes("seed 1 → 2"), picture?.join(" | "));
      assert.ok(!picture?.some((line) => line.startsWith("prompt")), "a setting that did not change is not listed");
      assert.deepEqual([shape?.[0], shape?.[1]], ["Shape", "same settings"]);
      await browser.key("Escape");
      await browser.until(`!${COMPARING} && document.querySelector('.asset-hero')`, "the asset again");
      assert.equal(await browser.evaluate(param("compare")), null);
      await click(".asset-bar .compare-versions");
      await browser.until(COMPARING, "the comparison again");
      await click(".asset-view .crumb a");
      await browser.until(`!${COMPARING} && document.querySelector('.asset-hero')`, "Close to leave it");
    });

    test(`a comparison shows the words added and removed, and never raw settings, at ${viewport.name}`, async () => {
      await open(viewport, "asset=oil-lamp&compare=1-2", COMPARING);
      const seen = await browser.evaluate<{ lines: string[]; text: string; sideways: boolean }>(`(() => {
        const page = document.querySelector('.asset-compare');
        return {
          lines: [...page.querySelectorAll('.compare-step .diff')].map((e) => e.textContent),
          text: page.textContent,
          sideways: page.scrollWidth > page.clientWidth,
        };
      })()`);
      assert.ok(seen.lines.includes("prompt + “folding” − “thick iron”"), seen.lines.join(" | "));
      assert.ok(seen.lines.includes("style pictures: + 1, − 1"), seen.lines.join(" | "));
      assert.doesNotMatch(seen.text, /\[\{|"output":|undefined/);
      assert.equal(seen.sideways, false);
    });

    test(`no stored round name is text of the page, at ${viewport.name}`, async () => {
      await open(viewport, "asset=lantern&stage=concept", `${FACTS_READY} && ${VERSIONS}.length === 2`);
      await browser.until(
        "((fold) => fold.open || (fold.querySelector('summary').click(), false))(document.querySelector('.asset-rounds'))",
        "the pictures by version",
      );
      await browser.until("document.querySelector('.provenance dl, .provenance .note')", "the record of the file");
      await browser.evaluate("document.querySelector('.provenance').open = true");
      const seen = await browser.evaluate<string>("document.querySelector('.asset-view').innerText");
      assert.match(seen, /Version 1 · Props, first pictures/i);
      assert.doesNotMatch(seen, ROUND_NAMES);
      const labels = await browser.evaluate<string[]>(
        "[...document.querySelectorAll('.asset-view [aria-label], .asset-view [title]')].flatMap((e) => [e.ariaLabel ?? '', e.title])",
      );
      assert.doesNotMatch(labels.join("\n"), ROUND_NAMES);
      await click('.asset-stage [data-action="rerun"]');
      await browser.until("document.querySelector('dialog[open] .rerun-params')", "the question before a rerun");
      const question = await browser.evaluate<string>("document.querySelector('dialog[open]').innerText");
      assert.match(question, /Version 2 stays as it is/);
      assert.doesNotMatch(question, ROUND_NAMES);
      assert.doesNotMatch(question, /\bstage\b/i);
      await browser.key("Escape");
      await open(viewport, "asset=lantern&compare=1-2", COMPARING);
      assert.doesNotMatch(await browser.evaluate("document.querySelector('.asset-view').innerText"), ROUND_NAMES);
      await open(viewport, "asset=lantern", `${VERSIONS}.length === 2 && document.querySelector('.asset-lit img')`);
      await click(".asset-lit");
      const record = "document.querySelector('#lightbox .provenance')";
      await browser.until(`${record}?.querySelector('dl')`, "the record of the larger picture");
      await browser.evaluate(`${record}.open = true`);
      const larger = await browser.evaluate<string>("document.querySelector('#lightbox').innerText");
      assert.doesNotMatch(larger, ROUND_NAMES);
      assert.doesNotMatch(larger, /\bstage\b|\bround\b/i);
    });

    test(`the picture is not covered while the details are closed, at ${viewport.name}`, async () => {
      await open(viewport, "asset=lantern", `${VERSIONS}.length === 2 && document.querySelector('.asset-hero img')`);
      const covered = await browser.evaluate<string[]>(`(() => {
        const r = document.querySelector('.asset-hero .asset-lit').getBoundingClientRect();
        const points = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((x) => [0.05, 0.3, 0.5, 0.7].map((y) => [r.x + r.width * x, r.y + r.height * y]));
        return points.map(([x, y]) => document.elementFromPoint(x, y)).filter((e) => !e?.closest('.asset-lit')).map((e) => e?.className ?? 'none');
      })()`);
      assert.deepEqual(covered, []);
      const coral = await browser.evaluate<string[]>(`(() => {
        const probe = document.createElement('i');
        probe.style.color = 'var(--coral)';
        document.body.append(probe);
        const tone = getComputedStyle(probe).color;
        probe.remove();
        return [...document.querySelectorAll('body *')]
          .filter((e) => e.getBoundingClientRect().width > 1 && [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderTopColor].includes(tone))
          .map((e) => e.textContent.trim());
      })()`);
      assert.equal(coral.length, 1, coral.join(" | "));
      const full = await browser.evaluate<{ cut: boolean; whole: string; sideways: boolean }>(`(() => {
        const line = [...${VERSIONS}[1].querySelectorAll('small')].at(-1);
        return { cut: line.scrollWidth > line.clientWidth && line.getClientRects().length === 1, whole: line.textContent, sideways: document.documentElement.scrollWidth > innerWidth };
      })()`);
      assert.deepEqual(full, { cut: true, whole: `“${COMMENT}”`, sideways: false });
      assert.ok(
        (await browser.evaluate<string>("document.querySelector('.version-reading').textContent")).includes(COMMENT),
        "the reading line holds the whole comment",
      );
    });
  }

  test("an asset from before steps recorded themselves says what is not recorded, and keeps what is", async () => {
    await open(LAPTOP, "asset=anvil", FACTS_READY);
    await openDetails();
    const [picture] = await stations();
    assert.deepEqual(picture?.lines, ["FLUX.2 klein 4B · e7b7dc2", "where: not recorded", "58 s · cost: not recorded"]);
    assert.deepEqual(picture?.missing, ["where: not recorded", "cost: not recorded"]);
    assert.equal(
      await browser.evaluate("getComputedStyle(document.querySelector('.step-line .not-recorded')).fontStyle"),
      "italic",
    );
  });

  test("a model that was added says that it was made outside Thurcast", async () => {
    await open(LAPTOP, "type=3d&asset=teapot", FACTS_READY);
    await openDetails();
    const [added] = await stations();
    assert.equal(added?.name, "Model added");
    assert.equal(added?.lines[0], "made outside Thurcast");
    assert.equal(await browser.evaluate("Boolean(document.querySelector('.compare-versions'))"), false);
  });

  test("a kept step says from which version, on the line and once in the comparison", async () => {
    await open(LAPTOP, "asset=kettle", FACTS_READY);
    await openDetails();
    assert.deepEqual(
      (await stations()).map(({ name, beside }) => [name, beside]),
      [
        ["Picture", "kept from Version 1"],
        ["Shape", ""],
      ],
    );
    await click(".compare-versions");
    await browser.until(COMPARING, "the comparison");
    assert.deepEqual(
      await browser.evaluate(
        "[...document.querySelectorAll('.compare-step')].map((s) => s.querySelectorAll('.compare-cell').length)",
      ),
      [1, 2],
    );
  });

  test("picking a step stays on the version shown, also when the address names no version", async () => {
    await open(LAPTOP, "asset=whistle&stage=texture", `${FACTS_READY} && ${CURRENT} === 'Version 1'`);
    await click('.step-line [data-stage="picture"]');
    await browser.until(`${param("stage")} === 'picture'`, "the picked step");
    assert.equal(await browser.evaluate(CURRENT), "Version 1");
    assert.equal(await browser.evaluate(`${MADE}.Seed`), "5");
  });

  test("a version without a model shows its own picture, and picking a step keeps the model of the older one", async () => {
    const model = "document.querySelector('.asset-hero .turntable-slot')";
    await open(
      LAPTOP,
      "type=3d&asset=bell",
      `${FACTS_READY} && ${CURRENT} === 'Version 2' && /\\/r2\\//.test(${HERO})`,
    );
    assert.equal(await browser.evaluate(`Boolean(${model})`), false);
    await browser.evaluate(`${VERSIONS}[0].click()`);
    await browser.until(`${model} && ${CURRENT} === 'Version 1'`, "the model of Version 1");
    await openDetails();
    await browser.until("document.querySelector('.step-line [data-stage=\"picture\"]')", "the steps of Version 1");
    await click('.step-line [data-stage="picture"]');
    await browser.until(`${param("stage")} === 'picture'`, "the picked step");
    assert.equal(await browser.evaluate(`Boolean(${model})`), true);
    assert.equal(await browser.evaluate(CURRENT), "Version 1");
  });

  test("a step that did not run on the newest version offers no file of an older one", async () => {
    await open(LAPTOP, "asset=horn", `${FACTS_READY} && ${CURRENT} === 'Version 2'`);
    await openDetails();
    await click('.step-line [data-stage="shape"]');
    const block = "document.querySelector('.asset-step[data-step=\"shape\"]')";
    await browser.until(`${block}?.querySelector('[data-action="stage-only"]')`, "the step that waits to run");
    assert.match(await browser.evaluate(`${block}.innerText`), /No file yet/);
    assert.equal(await browser.evaluate(`Boolean(${block}.querySelector('[data-action="rerun"]'))`), false);
  });

  test("an asset opened again from the list shows the version made meanwhile", async () => {
    await open(LAPTOP, "", "document.querySelector('a[href*=\"asset=drum\"]')");
    const opened = "document.querySelector('a[href*=\"asset=drum\"]').click()";
    await browser.evaluate(opened);
    await browser.until(`${FACTS_READY} && ${VERSIONS}.length === 0`, "its only version");
    await browser.key("Escape");
    await browser.until("!document.querySelector('.asset-view')", "the list");
    run("drum-2", "drum", [stage("picture", { params: { seed: 2 } })], { round: "r2" });
    await browser.evaluate(opened);
    await browser.until(`${VERSIONS}.length === 2`, "the new version");
  });

  test("a version made while the page starts is on the row", async () => {
    const { identifier } = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const ask = window.fetch;
        const released = new Promise((release) => { window.releaseSummary = release; });
        window.fetch = async (url, ...rest) => {
          if (String(url).endsWith('/api/summary')) {
            window.summaryIsHeld = true;
            await released;
          }
          return ask(url, ...rest);
        };
      })()`,
    })) as { identifier: string };
    try {
      await open(LAPTOP, "asset=jug", `${FACTS_READY} && window.summaryIsHeld`);
      assert.equal(await browser.evaluate(`${VERSIONS}.length`), 0);
      run("jug-2", "jug", [stage("picture", { params: { seed: 2 } })], { round: "r2" });
      await browser.evaluate("window.releaseSummary()");
      await browser.until(`${VERSIONS}.length === 2`, "the version made meanwhile");
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("Escape leaves the comparison from the list that picks a version", async () => {
    await open(LAPTOP, "asset=whistle&compare=2-3", `${COMPARING} && document.querySelector('#compare-a')`);
    await browser.evaluate(`(() => {
      const list = document.querySelector('#compare-a');
      list.focus();
      list.value = '1';
      list.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await browser.until(`${param("compare")} === '1-3' && ${COMPARING}`, "Version 1 beside Version 3");
    assert.equal(await browser.evaluate("document.activeElement.id"), "compare-a");
    const sameVersion = "[...document.querySelectorAll('.asset-compare option:disabled')].map((o) => o.value)";
    assert.deepEqual(await browser.evaluate(sameVersion), ["3", "1"]);
    await browser.key("Escape");
    await browser.until(`!${COMPARING} && document.querySelector('.asset-hero')`, "the asset again");
  });

  test("a version the asset does not have opens the newest, and a comparison with it says why", async () => {
    await open(LAPTOP, "asset=lantern&version=9", `${CURRENT} === 'Version 2'`);
    await open(LAPTOP, "asset=lantern&compare=1-9", "document.querySelector('.asset-compare [role=alert]')");
    assert.match(await browser.evaluate("document.querySelector('.asset-compare').textContent"), /no Version 9/);
  });
});
