import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { REMADE, addRemadeAsset, standInBlender, storeOfModels, type StandInBlender } from "./model-store.ts";
import { answer, fileOf, type Side } from "./command-support.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { keepVersion } from "../../core/src/current-version.ts";
import { configFileOf, storeWithReplacedVersions } from "./replaced-store.ts";
import { GLASS, HANDLE, MANY, RENT_IT, storeOfVersions } from "./version-store.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");
const BOTH = [LAPTOP, PHONE];
const OTHER_ASSETS = 500;

const ROW = "document.querySelector('.version-row')";
const ENTRIES = "[...document.querySelectorAll('.version-entry:not([hidden])')]";
const SHOWN = `document.querySelector('.version-entry a[aria-current="true"] b')?.textContent`;
const READING = `Object.fromEntries([...document.querySelectorAll('.version-reading dt')].map((dt) => [dt.textContent, dt.nextElementSibling.textContent.replace(/\\s+/g, ' ').trim()]))`;
const STEPS = "[...document.querySelectorAll('.step-line b')].map((e) => e.textContent)";
const PICTURE = "decodeURIComponent(document.querySelector('.asset-hero .asset-lit img')?.src ?? '')";
const VIEW = "document.querySelector('.turntable-view')";
const LOADED = `${VIEW}?.dataset.loaded === 'true'`;
const MODEL = "decodeURIComponent(document.querySelector('[data-turntable][data-model]')?.dataset.model ?? '')";
const NAME = "document.querySelector('.asset-view h2')?.textContent";
const param = (name: string) => `new URL(location).searchParams.get('${name}')`;
const isShown = (version: number) => `${SHOWN} === 'Version ${version}'`;
const ASKED = `performance.getEntriesByType('resource').map((e) => ({ url: decodeURIComponent(e.name), at: e.startTime, bytes: e.transferSize }))`;
const ROUND_NAMES = /\br\d+(-\d+)?\b|\bfinal-\d+\b/i;
const CORAL = `(() => {
  const probe = document.createElement('i');
  probe.style.color = 'var(--coral)';
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll('body *')]
    .filter((e) => e.getBoundingClientRect().width > 1 && !e.closest('[inert]') && [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderTopColor].includes(tone))
    .map((e) => e.textContent.trim());
})()`;

type Asked = { url: string; at: number; bytes: number };
type Entry = { name: string; says: string[]; current: boolean; preview: string };
const DRAWN = `${ENTRIES}.map((e) => ({
  name: e.querySelector('b').textContent,
  says: [...e.querySelectorAll('a > :is(small, .version-state)')].map((s) => s.textContent),
  current: e.classList.contains('is-current') && e.querySelector('em')?.textContent === 'current',
  preview: e.querySelector('.version-preview').textContent || decodeURIComponent(e.querySelector('.version-preview img').dataset.src),
}))`;

describe("Assets: the row of versions under the picture", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;

  const open = async (viewport: Viewport, query: string, ready = ROW) => {
    await browser.viewport(viewport);
    await browser.open(`${assets}?${query}`, ready);
  };
  const pick = (version: number) =>
    browser.evaluate(`document.querySelector('.version-entry[data-version="${version}"] a').click()`);
  const reading = () => browser.evaluate<Record<string, string>>(READING);
  const asked = () => browser.evaluate<Asked[]>(ASKED);

  before(async () => {
    const { world, config } = await storeOfVersions(OTHER_ASSETS);
    rmSync(join(world.store, "anvil", "picture", "r1", "front.png"));
    dashboard = await startDashboard(["--config", config], { env: world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of BOTH) {
    test(`five versions stand in order, oldest first, and the current one is marked, at ${viewport.name}`, async () => {
      await open(viewport, "type=2d&asset=lantern", `${isShown(5)} && ${PICTURE}`);
      const drawn = await browser.evaluate<Entry[]>(DRAWN);
      assert.deepEqual(
        drawn.map(({ name, says, current }) => [name, ...says, current]),
        [
          ["Version 1", "12 Dec", "approved", "first version", false],
          ["Version 2", "14 Dec", "approved", `“${HANDLE}”`, false],
          ["Version 3", "15 Dec · 2 tries", "checked", "added: shape, 2 tries", false],
          ["Version 4", "16 Dec", "failed", `“${GLASS}”`, false],
          ["Version 5", "17 Dec · 1 clip", "checked", `“${RENT_IT}”`, true],
        ],
      );
      assert.equal(drawn[3]?.preview, "no result");
      assert.match(drawn[4]?.preview ?? "", /picture\/r2\/front\.png\?w=160/);
      assert.match(
        await browser.evaluate("document.querySelector('.version-entry.is-current .preview-says').textContent"),
        /^The picture, not the model: /,
      );
      const layout = await browser.evaluate<Record<string, boolean>>(`(() => {
        const row = ${ROW}.getBoundingClientRect();
        const list = document.querySelector('.version-list');
        const hero = document.querySelector('.asset-hero');
        return {
          page: document.documentElement.scrollWidth > innerWidth,
          hero: hero.scrollWidth > hero.clientWidth,
          rowWithin: row.left >= 0 && row.right <= innerWidth,
          scrollsInside: list.scrollWidth > list.clientWidth,
          under: document.querySelector('.asset-lit').getBoundingClientRect().bottom <= row.top,
        };
      })()`);
      assert.deepEqual(layout, {
        page: false,
        hero: false,
        rowWithin: true,
        scrollsInside: viewport === PHONE,
        under: true,
      });
      const text = await browser.evaluate<string>(`${ROW}.innerText`);
      assert.match(text, /5 versions/);
      assert.match(text, /2 approved · 1 failed/);
      assert.equal(
        await browser.evaluate("document.querySelector('.version-now').textContent"),
        "Version 5 of 5 · current",
      );
    });

    test(`nothing covers the picture, one control is coral, and no stored name is text, at ${viewport.name}`, async () => {
      await open(
        viewport,
        "type=2d&asset=lantern",
        `${isShown(5)} && ${PICTURE} && document.querySelector('.regenerate-open')`,
      );
      const covered = await browser.evaluate<string[]>(`(() => {
        const r = document.querySelector('.asset-hero .asset-lit').getBoundingClientRect();
        const points = [0.1, 0.5, 0.9].flatMap((x) => [0.05, 0.4, 0.75].map((y) => [r.x + r.width * x, r.y + r.height * y]));
        return points.map(([x, y]) => document.elementFromPoint(x, y)).filter((e) => !e?.closest('.asset-lit')).map((e) => e?.className ?? 'none');
      })()`);
      assert.deepEqual(covered, []);
      await browser.until(`${CORAL}.length > 0`, "the page at rest");
      const coral = await browser.evaluate<string[]>(CORAL);
      assert.equal(coral.length, 1, coral.join(" | "));
      for (const version of [5, 4, 3, 2, 1]) {
        await pick(version);
        await browser.until(isShown(version), `Version ${version}`);
        const seen = await browser.evaluate<string>(
          "[document.querySelector('.asset-view').innerText, ...[...document.querySelectorAll('.asset-view :is([aria-label], [title])')].flatMap((e) => [e.ariaLabel ?? '', e.title])].join('\\n')",
        );
        assert.doesNotMatch(seen, ROUND_NAMES);
      }
    });

    test(`picking Version 2 changes the picture, the reading line, the steps and the address, and a reload keeps it, at ${viewport.name}`, async () => {
      await open(viewport, "type=2d&asset=lantern", isShown(5));
      await pick(2);
      const isSecond = `${isShown(2)} && /picture\\/r2\\/front/.test(${PICTURE}) && ${param("version")} === '2' && ${STEPS}.join() === 'Picture'`;
      await browser.until(isSecond, "Version 2");
      const said = await reading();
      assert.match(said["Version 2"] ?? "", /14 Dec 2026.*approved.*started from Version 1/);
      assert.match(said.Changed ?? "", /prompt: \+ “thin wire handle”/);
      assert.equal(
        await browser.evaluate("document.querySelector('.version-diff ins').textContent"),
        `+ “thin wire handle”`,
      );
      assert.match(said.Changed ?? "", /seed 41 → 57/);
      assert.equal(said.Why, `“${HANDLE}”, your comment when you regenerated`);
      assert.match(
        said["Made with"] ?? "",
        /^picture model, revision 9be02d1 · this computer, RTX 3070 8 GB · 38 s · cost not recorded/,
      );
      assert.equal(
        await browser.evaluate("document.querySelector('.version-now').textContent"),
        "Version 2 of 5 · Version 5 is current",
      );
      await browser.open(await browser.evaluate<string>("location.href"), isSecond);
    });

    test(`a failed version has its place, its fault and no result, at ${viewport.name}`, async () => {
      await open(viewport, "type=2d&asset=lantern&version=4", isShown(4));
      assert.equal(
        await browser.evaluate("document.querySelector('.asset-hero .no-result').textContent"),
        "Version 4 made no result. The shape step failed.",
      );
      const said = await reading();
      assert.match(said.Changed ?? "", /^resolution 512 → 1024/);
      assert.match(said.Why ?? "", new RegExp(`^“${GLASS}”`));
      assert.match(said.Fault ?? "", /^out of GPU memory after 2 min 04 s on this computer, RTX 3070 8 GB/);
      assert.equal(said["Made with"], undefined);
    });

    test(`the link in the reading line opens every step in Details, at ${viewport.name}`, async () => {
      await open(viewport, "type=2d&asset=lantern&version=3", `${isShown(3)} && ${STEPS}.length`);
      await browser.evaluate("document.querySelector('.version-reading [data-action=\"asset-details\"]').click()");
      await browser.until("document.querySelector('.step-line').getBoundingClientRect().width > 0", "the steps");
    });

    test(`an asset from before the feature says what is not recorded, at ${viewport.name}`, async () => {
      await open(viewport, "type=2d&asset=anvil&version=2", isShown(2));
      const second = await reading();
      assert.match(second.Changed ?? "", /^seed 12 → 30/);
      assert.equal(second.Why, "not recorded");
      assert.match(second["Made with"] ?? "", /place not recorded · time not recorded · cost not recorded/);
      await pick(3);
      await browser.until(isShown(3), "Version 3");
      assert.equal((await reading()).Changed, "nothing recorded differs from Version 2");
      const [first] = await browser.evaluate<Entry[]>(DRAWN);
      assert.equal(first?.preview, "file not on this computer");
      await pick(1);
      await browser.until(isShown(1), "Version 1");
      assert.equal(
        await browser.evaluate("document.querySelector('.asset-hero .no-result').textContent"),
        "The files of Version 1 are not on this computer.",
      );
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth > innerWidth"), false);
    });

    test(`a long row opens at the version on show and scrolls inside itself, at ${viewport.name}`, async () => {
      await open(viewport, "type=2d&asset=oil-lamp&version=20", isShown(20));
      const seen = await browser.evaluate<{ inView: boolean; sideways: boolean; long: boolean }>(`(() => {
        const list = document.querySelector('.version-list').getBoundingClientRect();
        const at = document.querySelector('.version-entry[data-version="20"]').getBoundingClientRect();
        return { inView: at.left >= list.left && at.right <= list.right, sideways: document.documentElement.scrollWidth > innerWidth, long: ${ENTRIES}.length === ${MANY} };
      })()`);
      assert.deepEqual(seen, { inView: true, sideways: false, long: true });
      const months = await browser.evaluate(
        "[...document.querySelectorAll('.version-month')].map((e) => e.textContent)",
      );
      assert.deepEqual(months, ["Nov", "Dec"]);
      if (viewport === PHONE)
        assert.match(await browser.evaluate("document.querySelector('.version-older').innerText"), /^‹ \d+ older$/);
      await browser.key("Home");
      await browser.until(isShown(1), "the oldest");
      await browser.key("End");
      await browser.until(isShown(MANY), "the newest");
      const last = `(() => { const list = document.querySelector('.version-list').getBoundingClientRect(); const e = ${ENTRIES}.at(-1).getBoundingClientRect(); return e.right <= list.right + 1 && e.left >= list.left; })()`;
      assert.equal(await browser.evaluate(last), true);
    });
  }

  const IN_VIEW = `(() => {
    const list = document.querySelector('.version-list')?.getBoundingClientRect();
    const at = document.querySelector('.version-entry[data-version="20"]')?.getBoundingClientRect();
    return Boolean(list?.width && at.left >= list.left && at.right <= list.right);
  })()`;

  test("the version on show is in view again after Compare", async () => {
    await open(LAPTOP, "type=2d&asset=oil-lamp&version=20", `${isShown(20)} && ${STEPS}.length`);
    await browser.key("c");
    await browser.until("document.querySelector('.asset-compare .compare-step')", "the comparison");
    await browser.key("Escape");
    await browser.until(IN_VIEW, "Version 20 in the row");
  });

  test("the version on show is in view again after Details on a phone", async () => {
    await open(PHONE, "type=2d&asset=oil-lamp&version=20", `${isShown(20)} && ${STEPS}.length`);
    await browser.key("i");
    await browser.until("document.querySelector('.version-list').clientWidth === 0", "Details in place of the row");
    await browser.key("i");
    await browser.until(IN_VIEW, "Version 20 in the row");
  });

  const SEEN_FROM = `[${VIEW}.dataset.azimuth, Number(${VIEW}.dataset.distance).toFixed(3)]`;
  const press = (label: string) =>
    browser.evaluate(
      `[...document.querySelectorAll('.model-viewer button')].find((b) => [b.textContent.trim(), b.ariaLabel, b.title].includes(${JSON.stringify(label)})).click()`,
    );

  test("P and N go from model to model with the same angle and zoom, also over a version with no result", async () => {
    await open(LAPTOP, "type=3d&asset=lantern&version=3", `${isShown(3)} && ${LOADED}`);
    await press("Side");
    const side = await browser.evaluate<string[]>(SEEN_FROM);
    await browser.key("n");
    await browser.until(`${isShown(4)} && !${VIEW}`, "the failed version");
    await browser.key("n");
    await browser.until(`${isShown(5)} && /game\\/final-5/.test(${MODEL}) && ${LOADED}`, "the model of Version 5");
    assert.equal((await browser.evaluate<string[]>(SEEN_FROM))[0], side[0]);
    await browser.key("p");
    await browser.key("p");
    await browser.until(`${isShown(3)} && ${LOADED}`, "the model of Version 3");
    assert.deepEqual(await browser.evaluate(SEEN_FROM), side);
    await browser.key("p");
    await browser.until(`${isShown(2)} && /picture\\/r2/.test(${PICTURE})`, "the picture of a version with no model");
  });

  test("the keys that were there do what they did", async () => {
    await open(LAPTOP, "type=3d&asset=lantern", `${isShown(5)} && ${LOADED}`);
    const pressed = `[...document.querySelectorAll('.mv-surface button')].find((b) => b.getAttribute('aria-pressed') === 'true')?.textContent`;
    await browser.key("4");
    assert.equal(await browser.evaluate(pressed), "Mesh only");
    await browser.key("1");
    assert.equal(await browser.evaluate(pressed), "Texture");
    await browser.evaluate("document.querySelector('.mv-clips button, .mv-animations button').click()");
    await browser.until(`${VIEW}.dataset.drawing === 'true'`, "the clip to play");
    await browser.evaluate("document.activeElement.blur()");
    await browser.key(" ");
    await browser.until(`${VIEW}.dataset.drawing === 'false'`, "Space to stop it");
    const moment = "document.querySelector('.mv-moment input').value";
    await browser.key(",");
    const at = await browser.evaluate<string>(moment);
    await browser.key(".");
    assert.notEqual(await browser.evaluate(moment), at);
    await browser.key(",");
    assert.equal(Number(await browser.evaluate(moment)).toFixed(2), Number(at).toFixed(2));
    await browser.key("i");
    await browser.until("document.querySelector('.asset-details').getBoundingClientRect().width", "the details");
    await browser.key("i");
    await open(LAPTOP, "type=2d&asset=lantern&version=2", `${isShown(2)} && document.querySelector('a[data-go=next]')`);
    await browser.key("ArrowRight");
    await browser.until(`${NAME} !== 'lantern'`, "the next asset");
    assert.equal(await browser.evaluate(param("version")), null);
    await browser.key("k");
    await browser.until(`${NAME} === 'lantern' && ${isShown(5)}`, "the asset before, at its current version");
    await browser.key("c");
    await browser.until("document.querySelector('.asset-compare .compare-step')", "the comparison");
    await browser.key("Escape");
    await browser.until(ROW, "the asset again");
    await browser.key("Escape");
    await browser.until("!document.querySelector('.asset-view')", "the list");
  });

  test("a version made at noon UTC stands on the reader's own day", async () => {
    const day = "document.querySelector('.version-entry[data-version=\"1\"] small').textContent";
    await browser.send("Emulation.setTimezoneOverride", { timezoneId: "Pacific/Kiritimati" });
    try {
      await open(LAPTOP, "asset=lantern");
      assert.match(await browser.evaluate(day), /^13 Dec/);
    } finally {
      await browser.send("Emulation.setTimezoneOverride", { timezoneId: "" });
    }
  });

  test("a model keeps a stage of 300 px above the row on a phone", async () => {
    await open(PHONE, "type=3d&asset=lantern", `${isShown(5)} && ${LOADED}`);
    const height = await browser.evaluate<number>("document.querySelector('.mv-stage').getBoundingClientRect().height");
    assert.ok(height >= 300, `the stage is ${height} px high`);
  });

  test("tries stand inside their version, and each one opens large", async () => {
    await open(LAPTOP, "type=3d&asset=lantern&version=3", `${isShown(3)} && ${LOADED}`);
    const tries = "[...document.querySelectorAll('.version-reading .version-try')]";
    assert.deepEqual(await browser.evaluate(`${tries}.map((e) => e.textContent)`), ["seed 7", "seed 8"]);
    for (const [index, folder] of ["r2-1", "r2-2"].entries()) {
      await browser.evaluate(`${tries}[${index}].click()`);
      await browser.until(`${MODEL}.includes('/${folder}/') && ${LOADED} && ${isShown(3)}`, `try ${index + 1}`);
      assert.equal(await browser.evaluate(`${tries}[${index}].getAttribute('aria-current')`), "true");
    }
  });

  test("a filter narrows the row, says so, and P and N follow it", async () => {
    await open(LAPTOP, "type=3d&asset=lantern", isShown(5));
    const filters = "[...document.querySelectorAll('.version-filters button')]";
    assert.deepEqual(await browser.evaluate(`${filters}.map((e) => e.textContent)`), [
      "all 5",
      "with a model 2",
      "approved 2",
    ]);
    await browser.evaluate(`${filters}[1].click()`);
    await browser.until(`${ENTRIES}.length === 2`, "the versions with a model");
    assert.match(await browser.evaluate(`${ROW}.innerText`), /showing 2 of 5/);
    await browser.key("p");
    await browser.until(isShown(3), "the model before");
    await browser.evaluate(`${filters}[0].click()`);
    await browser.until(`${ENTRIES}.length === 5`, "every version");
  });

  test("an asset with one version has no row", async () => {
    await open(LAPTOP, "asset=teapot", `${PICTURE} && ${STEPS}.length`);
    assert.equal(await browser.evaluate(`Boolean(${ROW})`), false);
  });

  test("an old address that names a file or a step opens the version that holds it", async () => {
    await open(LAPTOP, "type=3d&asset=lantern&model=lantern/shape/r2-1/model.glb", `${isShown(3)} && ${LOADED}`);
    assert.match(await browser.evaluate(MODEL), /r2-1/);
    await open(LAPTOP, "type=2d&asset=lantern&stage=picture", isShown(5));
    await open(LAPTOP, "type=2d&asset=lantern&version=9", isShown(5));
    await browser.until(`${STEPS}.length`, "the steps of the current version");
  });

  const PREVIEW = /\/thumb\/oil-lamp\/.*w=160/;
  const previews = async () => (await asked()).filter(({ url }) => PREVIEW.test(url));

  for (const [named, version] of [
    ["", MANY],
    [`&version=${MANY}`, MANY],
    ["&version=20", 20],
  ] as const)
    test(`${MANY} versions ask for one line and the previews in view, at "asset=oil-lamp${named}"`, async () => {
      await open(LAPTOP, `type=2d&asset=oil-lamp${named}`, `${isShown(version)} && ${STEPS}.length`);
      await browser.until("document.querySelector('.version-preview img[src]')?.complete", "a preview");
      await browser.evaluate("new Promise((done) => setTimeout(done, 600))");
      const all = await asked();
      const line = all.filter(({ url }) => url.includes("/api/asset-versions"));
      const drawn = all.filter(({ url }) => PREVIEW.test(url));
      const steps = all.filter(({ url }) => url.includes("/api/asset-steps"));
      const large = all.filter(({ url }) => /\/(img|file)\/oil-lamp\//.test(url));
      assert.equal(line.length, 1);
      assert.ok((line[0]?.bytes ?? 0) <= 64 * 1024, `the line is ${line[0]?.bytes} bytes`);
      assert.equal(steps.length, 1, "the step report of the version on show only");
      assert.ok(drawn.length > 5 && drawn.length <= 14, `${drawn.length} previews`);
      const bytes = [...line, ...drawn].reduce((sum, each) => sum + each.bytes, 0);
      assert.ok(bytes > 0 && bytes <= 600 * 1024, `${bytes} bytes`);
      assert.equal(large.length, 1, large.map(({ url }) => url).join("\n"));
      assert.ok(
        drawn.every(({ at }) => at >= (large[0]?.at ?? Infinity)),
        "the picture on show is asked first",
      );
    });

  test(`scrolling the whole row asks for each preview once`, async () => {
    await open(LAPTOP, "type=2d&asset=oil-lamp", isShown(MANY));
    await browser.evaluate(`(async () => {
      const list = () => document.querySelector('.version-list');
      for (let left = list().scrollWidth; left > -400; left -= 400) {
        list().scrollLeft = left;
        await new Promise((done) => setTimeout(done, 60));
      }
    })()`);
    const every = "[...document.querySelectorAll('.version-preview img')].every((e) => e.src && e.complete)";
    await browser.until(every, "every preview");
    await browser.key("Home");
    await browser.until(isShown(1), "the oldest");
    const drawn = await previews();
    assert.equal(new Set(drawn.map(({ url }) => url)).size, drawn.length, "each once");
    const shown = await browser.evaluate(
      "new Set([...document.querySelectorAll('.version-preview img')].map((e) => e.dataset.src)).size",
    );
    assert.equal(drawn.length, shown, "one for each picture of the row");
    const bytes = drawn.reduce((sum, each) => sum + each.bytes, 0);
    assert.ok(bytes <= 1.6 * 1024 * 1024, `${bytes} bytes`);
  });
});

type Assets = Parameters<typeof batch>[2];

function runBatch(at: Side, round: string, asset: Assets[number], stages: Parameters<typeof batch>[3]) {
  answer(at, "batch", "add", fileOf("batch.json", batch(at.world, round, [asset], stages, { round })));
  answer(at, "batch", "run", round);
}

const LATE_CONNECTION = `{
  const Live = window.EventSource;
  window.EventSource = class extends EventTarget {
    constructor(address) {
      super();
      window.goLive = () => {
        const live = new Live(address);
        live.onopen = () => {
          this.onopen?.();
          window.isLive = true;
        };
      };
    }
    close() {}
  };
}`;

const lateAnswer = (path: string) => `{
  const ask = window.fetch;
  const held = [];
  let isHeld = true;
  window.fetch = async (...asked) => {
    const answer = await ask(...asked);
    if (!isHeld || !String(asked[0]?.url ?? asked[0]).includes(${JSON.stringify(path)})) return answer;
    await new Promise((resolve) => {
      held.push(resolve);
      window.letGo = () => {
        isHeld = false;
        for (const release of held) release();
      };
    });
    return answer;
  };
}`;
const changedAnswer = (path: string, change: string) => `{
  const ask = window.fetch;
  window.fetch = async (...asked) => {
    const answer = await ask(...asked);
    if (!String(asked[0]?.url ?? asked[0]).includes(${JSON.stringify(path)})) return answer;
    return (${change})(await answer.json());
  };
}`;
const LATE_LINE_ONLY = lateAnswer("/api/asset-versions?");
const LATE_LINE = `${LATE_LINE_ONLY}
{
  const Live = window.EventSource;
  window.stills = [];
  window.EventSource = class extends Live {
    constructor(address) {
      super(address);
      this.addEventListener("open", () => (window.isLive = true));
      this.addEventListener("still", ({ data }) => window.stills.push(JSON.parse(data).model));
    }
  };
}`;

describe("Assets: what a model and a state that asks nothing show in the row", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let blender: StandInBlender;
  let at: Side;
  let assets: string;
  const entry = (version: number) => `document.querySelector('.version-entry[data-version="${version}"]')`;
  const says = (version: number) => `(${entry(version)}.querySelector('.preview-says')?.textContent ?? '')`;
  const small = (version: number) =>
    `decodeURIComponent(${entry(version)}.querySelector('.version-preview img')?.src ?? '')`;

  before(async () => {
    blender = standInBlender();
    at = await storeOfModels(blender);
    await addRemadeAsset(at);
    for (const seed of [1, 2]) {
      const picture = stage("picture", { gate: "owner", params: { seed, files: ["front.png"] } });
      runBatch(at, `jug-${seed}`, "jug", [picture]);
    }
    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
  });

  after(async () => {
    blender?.release();
    await browser?.close();
    dashboard?.server.kill();
  });

  test("a model shows the picture it was made from with the words of the line, then its still", async () => {
    blender.hold();
    await browser.viewport(LAPTOP);
    await browser.open(`${assets}?type=3d&asset=${REMADE}`, `${ROW} && ${small(1)}`);
    assert.equal(await browser.evaluate(says(1)), "The picture, not the model yet");
    blender.release();
    await browser.until(`${small(1)}.includes('&still=') && ${says(1)} === ''`, "the still of Version 1", 20_000);
    assert.equal(await browser.evaluate(`Boolean(${entry(1)}.querySelector('.version-preview .model-still'))`), true);
  });

  async function addModel(asset: string, { hasPicture }: { hasPicture: boolean }) {
    const outside = scratchFolder();
    for (const [turn, shade] of [40, 90].entries()) {
      const picture = writePng(outside, `drawn-${turn}`, 48, 48, (x, y) => [x * 5, shade, y * 5, 255]);
      const mesh = await writeGlb(outside, `${asset}-${turn}`, [cube()], { translation: [asset.length, shade, 0] });
      const params = { concept: { copies: { "concept.png": picture } }, dense: { copies: { "mesh.glb": mesh } } };
      const steps = hasPicture ? [stage("concept"), stage("dense", { needs: ["concept"] })] : [stage("dense")];
      runBatch(at, `${asset}-${turn}`, { id: asset, kind: "prop", params }, steps);
    }
  }

  async function stillIsMade(asset: string, version: number) {
    for (let tries = 0; tries < 200; tries += 1) {
      const answer = await fetch(`${dashboard.base}/p/demo/api/asset-versions?asset=${asset}`);
      const { versions } = (await answer.json()) as { versions: unknown[] };
      if (JSON.stringify(versions[version - 1]).includes("&still=")) return;
      await pause(100);
    }
    assert.fail(`the still of Version ${version} is not made`);
  }

  async function withScript(source: string, run: () => Promise<void>) {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", { source });
    try {
      await run();
    } finally {
      blender.release();
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }

  const showsStill = (version: number) => `${ROW} && ${small(version)}.includes('&still=') && ${says(version)} === ''`;

  test("a still that is ready before the live connection opens shows once it does", async () => {
    await browser.open("about:blank", "true");
    await addModel("late-lamp", { hasPicture: true });
    blender.hold();
    await browser.viewport(LAPTOP);
    await withScript(LATE_CONNECTION, async () => {
      await browser.open(`${assets}?type=3d&asset=late-lamp`, `${ROW} && ${small(1)} && Boolean(window.goLive)`);
      assert.equal(await browser.evaluate(says(1)), "The picture, not the model yet");
      blender.release();
      await stillIsMade("late-lamp", 1);
      assert.equal(await browser.evaluate(says(1)), "The picture, not the model yet");
      await browser.evaluate("window.goLive()");
      await browser.until(showsStill(1), "the still of Version 1");
    });
  });

  test("a still drawn while the line is on its way shows when the line arrives", async () => {
    await browser.open("about:blank", "true");
    await addModel("slow-bell", { hasPicture: true });
    blender.hold();
    await withScript(LATE_LINE, async () => {
      const card = `document.querySelector('.asset-tile[data-asset="slow-bell"]')`;
      await browser.open(`${assets}?type=3d`, `${card} && window.isLive`);
      await browser.evaluate(`${card}.scrollIntoView({ block: "center" })`);
      await browser.until(`${card}.querySelector('img')?.naturalWidth > 0`, "the picture of the card");
      await browser.evaluate(`(${card}.querySelector('a') ?? ${card}).click()`);
      await browser.until("Boolean(window.letGo)", "the line to be held");
      blender.release();
      await browser.until("window.stills.some((model) => model.startsWith('slow-bell/'))", "the still", 20_000);
      await browser.evaluate("window.letGo()");
      await browser.until(showsStill(2), "the still of Version 2");
    });
  });

  test("a line that arrives after the connection opened still gets a still made before it", async () => {
    await browser.open("about:blank", "true");
    await addModel("slow-cup", { hasPicture: true });
    blender.hold();
    await withScript(`${LATE_CONNECTION}\n${LATE_LINE_ONLY}`, async () => {
      await browser.open(`${assets}?type=3d&asset=slow-cup`, "Boolean(window.goLive) && Boolean(window.letGo)");
      blender.release();
      const drawn = "document.querySelector('.asset-tile[data-asset=\"slow-cup\"] img')";
      await fetch(await browser.evaluate<string>(`${drawn}.src`));
      await stillIsMade("slow-cup", 2);
      await browser.evaluate("window.goLive()");
      await browser.until("window.isLive", "the live connection");
      await browser.evaluate("window.letGo()");
      await browser.until(showsStill(2), "the still of Version 2");
    });
  });

  test("an older model that no picture was made for gets its still from the row", async () => {
    await addModel("plain-key", { hasPicture: false });
    await browser.open(`${assets}?type=3d&asset=plain-key`, ROW);
    await browser.until(showsStill(1), "the still of Version 1", 20_000);
  });

  test("a version whose model is gone is not said to be missing while its still is looked for", async () => {
    const outside = scratchFolder();
    for (const shade of [30, 220]) {
      const still = writePng(outside, `still-${shade}`, 48, 48, () => [0, shade, shade, 255]);
      const model = await writeGlb(outside, `ring-${shade}`, [cube()], { translation: [0, shade, shade] });
      const { round } = answer<{ round: string }>(
        at,
        ...["asset", "add-model", "brass-ring", model, "--still", still, "--kind", "prop"],
      );
      rmSync(join(at.world.store, "brass-ring", "game", round, "model.glb"));
    }
    await withScript(lateAnswer("/api/asset-steps?"), async () => {
      await browser.open(`${assets}?type=2d&asset=brass-ring`, `${ROW} && Boolean(window.letGo)`);
      const hero = "document.querySelector('.asset-hero .asset-lit').textContent";
      assert.equal(await browser.evaluate(hero), "Loading the version…");
      await browser.evaluate("window.letGo()");
      await browser.until(`${PICTURE}.includes('still.png')`, "the still of Version 2");
    });
  });

  test("steps that cannot be read end the loading words and are named", async () => {
    const fails = `() => Response.json({ error: "the store is away" }, { status: 500 })`;
    await withScript(changedAnswer("/api/asset-steps?", fails), async () => {
      await browser.open(`${assets}?type=2d&asset=brass-ring`, ROW);
      const hero = "document.querySelector('.asset-hero')";
      await browser.until(`/versions could not be read/.test(${hero}.textContent)`, "the problem");
      assert.doesNotMatch(await browser.evaluate<string>(`${hero}.textContent`), /Loading/);
    });
  });

  for (const viewport of BOTH)
    test(`the longest state fits its entry, and a list cut short names no unit, at ${viewport.name}`, async () => {
      const state = "a later picture of Version 12 is the one to decide";
      const model = { name: "picture-model", revision: "9be02d1" };
      const list = [
        { label: "Picture", what: "words", field: "parts", text: "parts", added: ["lid"], removed: [], more_added: 4 },
        {
          label: "Picture",
          what: "model",
          old: { ...model, repository: "made-up/first" },
          new: { ...model, repository: "made-up/second" },
        },
      ];
      const change = `(line) => {
        line.versions[1].state = ${JSON.stringify(state)};
        line.versions[1].changed.list = ${JSON.stringify(list)};
        return Response.json(line);
      }`;
      await browser.viewport(viewport);
      await withScript(changedAnswer("/api/asset-versions?", change), async () => {
        await browser.open(`${assets}?type=2d&asset=jug&version=2`, `${ROW} && ${SHOWN} === 'Version 2'`);
        const drawn = `${entry(2)}.querySelector('.version-state')`;
        assert.equal(await browser.evaluate(`${drawn}.textContent`), state);
        const cut = `((e) => e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth)`;
        assert.equal(await browser.evaluate(`${cut}(${drawn}) || ${cut}(${entry(2)})`), false);
        const { Changed } = await browser.evaluate<Record<string, string>>(READING);
        assert.match(Changed ?? "", /parts: \+ “lid” and 4 more(?! words)/);
        assert.match(Changed ?? "", /model: made-up\/first → made-up\/second/);
      });
    });

  test("a still that settled earlier gives way to a newer answer, and the next one is taken", async () => {
    await browser.open(`${assets}?type=3d&asset=${REMADE}`, ROW);
    const shown = await browser.evaluate<string[]>(`(async () => {
      const row = await import("/version-row.js");
      const path = "tin-cup/dense/r1/mesh.glb";
      const waiting = { address: "/thumb/tin-cup?w=160&from=drawing", tag: "a", shows: "picture" };
      const read = async () => ({
        versions: [{ results: [{ tries: [{ path, small: { ...waiting }, says: "yet" }] }] }],
        attached: [],
      });
      const shows = () => row.lineOf("tin-cup").versions[0].results[0].tries[0].small.address;
      row.showStillInLine(path, { shows: "picture", address: "/drawing", tag: "a", says: "failed" });
      await row.loadLine("tin-cup", true, read);
      const seen = [shows()];
      row.showStillInLine(path, { shows: "picture", address: "/drawing", tag: "a", says: "failed" });
      seen.push(shows());
      row.showStillInLine(path, { shows: "model", address: "/still", tag: "b", says: null });
      return [...seen, shows()];
    })()`);
    assert.deepEqual(shown, ["/thumb/tin-cup?w=160&from=drawing", "/drawing", "/still"]);
  });

  test("a recorded still that is gone is never asked for as the large picture", async () => {
    const outside = scratchFolder();
    for (const shade of [10, 200]) {
      const still = writePng(outside, `still-${shade}`, 48, 48, () => [shade, shade, 0, 255]);
      const model = await writeGlb(outside, `hook-${shade}`, [cube()], { translation: [0, 0, shade] });
      const { round } = answer<{ round: string }>(
        at,
        ...["asset", "add-model", "iron-hook", model, "--still", still, "--kind", "prop"],
      );
      rmSync(join(at.world.store, "iron-hook", "game", round, "still.png"));
    }
    await browser.open(`${assets}?type=2d&asset=iron-hook`, `${ROW} && ${SHOWN} === 'Version 2'`);
    await browser.evaluate(`${entry(1)}.querySelector('a').click()`);
    await browser.until(`${SHOWN} === 'Version 1' && ${STEPS}.length > 0`, "Version 1");
    await pause(500);
    const asked = "performance.getEntriesByType('resource').map(({ name }) => decodeURIComponent(name))";
    assert.deepEqual(
      await browser.evaluate(`${asked}.filter((name) => name.includes('/img/') && name.includes('still.png'))`),
      [],
    );
  });

  for (const viewport of BOTH)
    test(`a version that a newer one replaced says so in full, inside its entry, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${assets}?type=2d&asset=jug&version=1`, `${ROW} && ${SHOWN} === 'Version 1'`);
      const state = `${entry(1)}.querySelector('.version-state')`;
      assert.equal(await browser.evaluate(`${state}.textContent`), "replaced by Version 2");
      assert.equal((await browser.evaluate<Record<string, string>>(READING)).State, "replaced by Version 2");
      assert.equal(await browser.evaluate(`${entry(2)}.querySelector('.version-state').textContent`), "checked");
      const isWhole = `((state) => state.scrollHeight <= state.clientHeight && state.scrollWidth <= state.clientWidth)(${state})`;
      assert.equal(await browser.evaluate(isWhole), true, "no word of the state is cut");
      const box = `((state, entry) => state.right <= entry.right && state.width > 0)(${state}.getBoundingClientRect(), ${entry(1)}.getBoundingClientRect())`;
      assert.equal(await browser.evaluate(box), true);
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth > innerWidth"), false);
    });
});

describe("Assets: the row with a version a person keeps", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  const world = storeWithReplacedVersions();
  const keep = (version: number) => keepVersion(world.store, "anvil", { version, kept_by: "owner", was: 3 });
  const MARKED = "document.querySelector('.version-entry.is-current b')?.textContent";
  const SAYS = "document.querySelector('.version-reading').textContent";
  const addressOf = (asset: string) => `${dashboard.base}/p/demo/assets?type=2d&asset=${asset}`;
  const open = async (named: string, version: number, asset = "anvil") => {
    await browser.open(`${addressOf(asset)}${named}`, `${ROW} && ${isShown(version)}`);
    await browser.until(`${STEPS}.length > 0`, "the steps of the version on show");
  };

  before(async () => {
    dashboard = await startDashboard(["--config", configFileOf(world)], { env: world.env });
    browser = await Browser.launch(chromium as string);
    await browser.viewport(LAPTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the page opens the kept version, and the newest one still says it waits for a review", async () => {
    keep(1);
    await open("", 1);
    assert.equal(await browser.evaluate(MARKED), "Version 1");
    assert.doesNotMatch(await browser.evaluate<string>(SAYS), /waits for your review/);
    await open("&version=3", 3);
    assert.match(await browser.evaluate<string>(SAYS), /checked, waits for your review/);
    assert.equal(
      await browser.evaluate("document.querySelector('.version-now').textContent"),
      "Version 3 of 3 · Version 1 is current",
    );
  });

  test("a kept version that waits says so, and the newest says it is asked after it", async () => {
    keep(2);
    await open("", 2);
    assert.match(await browser.evaluate<string>(SAYS), /checked, waits for your review/);
    await open("&version=3", 3);
    assert.match(await browser.evaluate<string>(SAYS), /asked after Version 2, which you keep/);
    assert.doesNotMatch(await browser.evaluate<string>(SAYS), /waits for your review/);
  });

  test("a version that waits says so also when a newer one failed", async () => {
    await open("", 2, "oil-lamp");
    assert.match(await browser.evaluate<string>(SAYS), /checked, waits for your review/);
    await open("&version=3", 3, "oil-lamp");
    assert.doesNotMatch(await browser.evaluate<string>(SAYS), /waits for your review/);
  });

  test("the kept version is on show also when the line of versions cannot be read", async () => {
    keep(2);
    const fails = `() => Response.json({ error: "the store is away" }, { status: 500 })`;
    const script = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: changedAnswer("/api/asset-versions?", fails),
    })) as { identifier: string };
    try {
      await browser.open(addressOf("anvil"), `${STEPS}.length > 0`);
      const view = await browser.evaluate<string>("document.querySelector('.asset-view').textContent");
      assert.match(view, /The versions could not be read/);
      assert.match(await browser.evaluate<string>("document.querySelector('.version-full').textContent"), /Version 2/);
      assert.doesNotMatch(view, /has no picture of its own/);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: script.identifier });
    }
  });
});
