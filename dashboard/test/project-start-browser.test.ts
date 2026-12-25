import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { createAsset } from "../../core/src/references/create.ts";
import { addReference, readLibrary } from "../../core/src/references/library.ts";
import { inForce, readDirections } from "../../core/src/references/direction.ts";
import { initStore, readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SECRET = "s3cret-for-the-start";
const STRIP = "document.querySelector('.start-steps')";
const DONE = "[...document.querySelectorAll('.start-steps .is-done b')].map((step) => step.textContent)";
const NOW = `document.querySelector('.start-steps [aria-current="step"] b')?.textContent`;
const by = "owner";

describe("starting a project", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  const root = tempDir("project-start");
  const skipped = tempDir("skipped");
  const used = makeWorld().store;
  const gone = tempDir("gone");
  const press = (action: string) => browser.clickAt(`[data-action="${action}"]`);
  const step = (name: string) =>
    browser.evaluate(
      `[...document.querySelectorAll('.start-steps a')].find((step) => step.textContent.includes(${JSON.stringify(name)})).click()`,
    );
  const coral = () => browser.evaluate<number>("document.querySelectorAll('main .btn.approve').length");

  before(async () => {
    initStore(skipped);
    await addReference(used, { title: "Lamp", note: "A lamp", state: "ready", by });
    await createAsset(used, GENERIC_PROJECT, { id: "lamp", kind: "prop", prompt: "A lamp" });
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [
          { id: "skipped", name: "Skipped", store: skipped },
          { id: "used", name: "Used", store: used },
          { id: "gone", name: "Gone", store: gone },
        ],
        fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, orchestration: true },
      }),
    );
    ({ server, base } = await startDashboard(["--config", config]));
    rmSync(gone, { recursive: true });
    browser = await Browser.launch(chromium as string);
    await browser.open(`${base}/p/used/ideas`, "document.querySelector('main h1')");
    await browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("a new project goes from the wizard to its first queued previews, step by step", async () => {
    await browser.viewport(sized("desktop"));
    const store = join(root, "meadow");
    await browser.open(`${base}/welcome`, `document.querySelector('[data-goto="project"]')`);
    await browser.clickAt('[data-goto="project"]');
    await browser.until(`document.querySelector('[name="name"]')`, "the project form");
    await browser.clickAt('[name="name"]');
    await browser.type("Meadow");
    await browser.clickAt('[name="store"]');
    await browser.type(store);
    await browser.clickAt('.wizard-form [type="submit"]');
    await browser.until(`location.pathname === "/p/meadow/ideas" && ${STRIP}`, "Ideas of the new project");
    await browser.clickAt('.side-nav a[href$="/pipeline"]');
    await browser.until("document.querySelector('.start-next a')", "Pipeline pointing to Ideas");
    await browser.clickAt(".start-next a");
    await browser.until(STRIP, "Ideas again");
    assert.deepEqual(await browser.evaluate(DONE), []);
    assert.equal(await browser.evaluate(NOW), "Add ideas");
    assert.equal(await coral(), 1);

    await addReference(store, {
      bytes: await flatPng("#19827d"),
      title: "Crate",
      group: "Dock props",
      takes: ["palette"],
      by,
    });
    await browser.clickAt("#idea-text");
    await browser.type("A storm lamp with a red glass");
    await browser.clickAt("#idea-save");
    await browser.until("document.querySelectorAll('.idea-card').length === 2", "both ideas", 15_000);
    assert.equal(await browser.evaluate(NOW), "Add ideas", "a draft does not complete the step");
    await browser.clickAt('.idea-group[data-group="Dock props"] [data-action="ideas-group-ready"]');
    await browser.until(`${NOW} === "Confirm the direction"`, "the second step");
    await browser.clickAt('.idea-group[data-group=""] [data-action="ideas-group-ready"]');
    await browser.until(`${STRIP}.textContent.includes("2 ready")`, "both ready");
    const picture = readLibrary(store).find(({ picture: found }) => found);
    await browser.clickAt(`.idea-card[data-idea="${picture?.id}"] .idea-open`);
    await browser.until(`document.querySelector('.idea-panel [data-action="idea-lead"]')`, "the panel");
    await browser.clickAt('.idea-panel [data-action="idea-lead"]');
    await browser.until("document.querySelector('.idea-lead')", "the leading idea");

    await step("Confirm the direction");
    await browser.until(`document.querySelector('[data-action="direction-draft"]')`, "the Direction tab");
    await press("direction-draft");
    await browser.until(`document.querySelector('[data-action="direction-confirm"]')`, "the proposal");
    assert.equal(await browser.evaluate(NOW), "Confirm the direction", "a proposal does not complete the step");
    await press("direction-confirm");
    await browser.confirm("the direction");
    await browser.until(`${NOW} === "Create the first assets"`, "the third step");
    assert.equal(inForce(readDirections(store))?.version, 1);

    await step("Create the first assets");
    await browser.until(`document.querySelector('[data-action="list-propose"]')`, "the Asset list tab");
    await press("list-propose");
    await browser.until("document.querySelectorAll('.list-row').length === 2", "two rows");
    assert.equal(readQueue(store).length, 0);
    for (const [ticked, row] of [":first-child", ":last-child"].entries()) {
      await browser.clickAt(`.list-row${row} [name="tick"]`);
      await browser.until(
        `document.querySelectorAll('.list-row [name="tick"]:checked').length === ${ticked + 1}`,
        "the tick",
      );
    }
    await press("list-create");
    await browser.confirm("creating");
    await browser.until(`${STRIP}?.textContent.includes("The first previews are queued")`, "the last word");
    assert.deepEqual(
      readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id, brief }) => [id, brief?.direction])),
      [
        ["dock-props", 1],
        ["a-storm-lamp-with-a-red", 1],
      ],
    );
    assert.equal(await coral(), 1);
    await browser.clickAt(".start-steps a");
    await browser.until(
      "/nothing has run yet/.test(document.querySelector('.start-next')?.textContent)",
      "the queued assets",
    );
    await browser.clickAt('.side-nav a[href$="/ideas"]');
    await browser.until(STRIP, "the last word again");
    await press("start-hide");
    await browser.until(`!${STRIP}`, "the strip gone");
    await browser.open(`${base}/p/meadow/ideas`, "document.querySelector('.idea-card')");
    assert.equal(await browser.evaluate(`${STRIP} === null`), true, "a project with an asset has no steps");
  });

  test("Skip for now opens Pipeline, which points back, and the steps do not return", async () => {
    await browser.open(`${base}/p/skipped/ideas`, STRIP);
    await press("start-skip");
    await browser.until(
      `location.pathname === "/p/skipped/pipeline" && document.querySelector('.start-next a')`,
      "Pipeline",
    );
    await browser.clickAt(".start-next a");
    await browser.until(`location.pathname === "/p/skipped/ideas" && document.querySelector('.empty-state')`, "Ideas");
    assert.equal(await browser.evaluate(`${STRIP} === null`), true);
    await browser.open(`${base}/p/skipped/ideas`, "document.querySelector('.empty-state')");
    assert.equal(await browser.evaluate(`${STRIP} === null`), true, "nor after a reload");
  });

  test("a project that already has an asset never shows the steps", async () => {
    await browser.open(`${base}/p/used/ideas`, "document.querySelector('.idea-card')");
    assert.equal(await browser.evaluate(`${STRIP} === null`), true);
  });

  test("a direction that could not be read is not shown as missing", async () => {
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: ["*/api/direction"] });
    await browser.evaluate(`localStorage.removeItem("thurcast-start-skipped:/p/skipped/ideas")`);
    await browser.open(`${base}/p/skipped/ideas`, "document.querySelector('.idea-tabs')");
    assert.equal(await browser.evaluate(`${STRIP} === null`), true);
    await browser.send("Network.setBlockedURLs", { urls: [] });
  });

  test("a project whose store folder is gone says so and is not started over", async () => {
    await browser.open(`${base}/p/gone/ideas`, "document.querySelector('main .action-reason')");
    assert.match(
      await browser.evaluate<string>("document.querySelector('main').textContent"),
      /store folder cannot be found/,
    );
    assert.equal(await browser.evaluate(`${STRIP} === null`), true);
  });

  const GONE_TEXT = "document.querySelector('main').textContent";

  test("Settings, where a lost store folder is changed, opens directly and from another page", async () => {
    const inSettings = `location.pathname.includes("/settings") && document.querySelector('main h1')?.textContent.includes("Settings") && !${GONE_TEXT}.includes("Loading…")`;
    await browser.open(`${base}/p/gone/settings`, inSettings);
    await browser.open(`${base}/p/gone/ideas`, "document.querySelector('main .action-reason')");
    await browser.evaluate(`document.querySelector('#side a[href$="/settings"]').click()`);
    await browser.until(inSettings, "Settings");
  });

  test("Assets of a lost store folder says it cannot be read, not that it is empty", async () => {
    await browser.open(`${base}/p/gone/assets`, `/could not be read|No assets yet/.test(${GONE_TEXT})`);
    assert.doesNotMatch(await browser.evaluate<string>(GONE_TEXT), /No assets yet/);
  });

  for (const name of ["desktop", "phone-390"])
    test(`the steps fit and can be touched at ${name} size`, async () => {
      await browser.viewport(sized(name));
      await browser.evaluate(`localStorage.removeItem("thurcast-start-skipped:/p/skipped/ideas")`);
      for (const tab of ["", "?tab=direction", "?tab=assets"]) {
        await browser.open(`${base}/p/skipped/ideas${tab}`, STRIP);
        assert.equal(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), true, tab);
        assert.deepEqual(
          await browser.evaluate(
            "[...document.querySelectorAll('.start-steps :is(a, button)')].filter((one) => one.getBoundingClientRect().height < 44).map((one) => one.textContent)",
          ),
          [],
        );
        assert.equal(await coral(), 1);
      }
    });
});
