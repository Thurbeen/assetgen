import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { createAsset } from "../../core/src/references/create.ts";
import { addReference, readLibrary } from "../../core/src/references/library.ts";
import { inForce, proposeDirection, readDirections } from "../../core/src/references/direction.ts";
import { draftDirection } from "../../core/src/references/draft.ts";
import { initStore, readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SECRET = "s3cret-for-the-start";
const EMPTY = "document.querySelector('#main .empty-state')";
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
        fleet: { access: { secret_file: join(root, "secret") } },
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

  test("a new project goes from the wizard to its first queued previews", async () => {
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
    await browser.until(`location.pathname === "/p/meadow/ideas" && ${EMPTY}`, "Ideas of the new project");
    await browser.clickAt('.side-nav a[href$="/pipeline"]');
    await browser.until("document.querySelector('.start-next a')", "Pipeline pointing to Ideas");
    await browser.clickAt(".start-next a");
    await browser.until(EMPTY, "Ideas again");
    assert.equal(await coral(), 1);

    await addReference(store, {
      bytes: await flatPng("#19827d"),
      title: "Crate",
      group: "Dock props",
      takes: ["palette"],
      by,
    });
    await addReference(store, { title: "A storm lamp with a red glass", note: "A storm lamp with a red glass", by });
    await browser.until("document.querySelectorAll('.idea-card').length === 2", "both ideas", 15_000);
    for (const { id } of readLibrary(store)) {
      await browser.clickAt(`.idea-card[data-idea="${id}"] .idea-open`);
      await browser.until(`document.querySelector('.idea-panel[data-idea="${id}"]')`, "the panel");
      await browser.clickAt(".idea-panel .idea-more");
      await browser.clickAt('.idea-panel [data-action="idea-state"][data-value="ready"]');
      await browser.until(`document.querySelector('.idea-card.is-ready[data-idea="${id}"]')`, "the idea to be ready");
    }
    const picture = readLibrary(store).find(({ picture: found }) => found);
    await browser.clickAt(`.idea-card[data-idea="${picture?.id}"] .idea-open`);
    await browser.until(`document.querySelector('.idea-panel[data-idea="${picture?.id}"]')`, "the panel");
    await browser.clickAt(".idea-panel .idea-more");
    await browser.clickAt('.idea-panel [data-action="idea-lead"]');
    await browser.until("document.querySelector('.idea-lead')", "the leading idea");

    await browser.clickAt('.idea-tabs a[href$="?tab=direction"]');
    await browser.until(
      `/thurcast direction draft/.test(document.querySelector(".empty-state")?.textContent)`,
      "the command",
    );
    await proposeDirection(store, await draftDirection(store, GENERIC_PROJECT), "agent painter");
    await browser.until(`document.querySelector('[data-action="direction-confirm"]')`, "the proposal", 15_000);
    await press("direction-confirm");
    await browser.confirm("the direction");
    await browser.until(
      "/Direction\\s*v1/.test(document.querySelector('.idea-tabs').textContent)",
      "the direction in force",
    );
    assert.equal(inForce(readDirections(store))?.version, 1);

    await browser.clickAt('.idea-tabs a[href$="?tab=assets"]');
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
    for (const end = Date.now() + 10_000; readQueue(store).length < 2 && Date.now() < end; ) await setTimeout(50);
    assert.deepEqual(
      readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id, brief }) => [id, brief?.direction])),
      [
        ["dock-props", 1],
        ["a-storm-lamp-with-a-red", 1],
      ],
    );
    await browser.clickAt('.side-nav a[href$="/pipeline"]');
    await browser.until(
      "/nothing has run yet/.test(document.querySelector('.start-next')?.textContent)",
      "the queued assets",
    );
  });

  test("a project whose store folder is gone says so and is not started over", async () => {
    await browser.open(`${base}/p/gone/ideas`, "document.querySelector('main .action-reason')");
    assert.match(
      await browser.evaluate<string>("document.querySelector('main').textContent"),
      /store folder cannot be found/,
    );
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
});
