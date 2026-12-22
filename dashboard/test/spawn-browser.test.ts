import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const SECRET = "secret-for-spawn-tests";
const chromium = findChromium();

type Manifest = {
  kind: string;
  metadata: { name: string; labels: Record<string, string> };
  spec: { brief: string; dispatch: boolean; harness?: string; workspace?: string[] };
};

describe("spawning an agent from the Agents page", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let server: ChildProcess;
  let base: string;
  let browser: Browser;
  const log = () => (existsSync(join(root, "fleet.log")) ? readFileSync(join(root, "fleet.log"), "utf8") : "");
  const applied = () =>
    readdirSync(join(root, "applied"))
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => JSON.parse(readFileSync(join(root, "applied", file), "utf8")) as { items: Manifest[] });
  const eventually = async (condition: () => boolean, what: string, ms = 8000) => {
    const end = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const click = async (selector: string) => {
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    assert.ok(
      await browser.evaluate<boolean>(
        `!!document.elementFromPoint(${point.x}, ${point.y})?.closest(${JSON.stringify(selector)})`,
      ),
      `${selector} is under the pointer`,
    );
    for (const type of ["mousePressed", "mouseReleased"])
      await browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  };
  const spawn = async (assets: string) => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    await browser.evaluate(`document.querySelector("[data-action=spawn-open]").click()`);
    await browser.until(`document.querySelector(".spawn [data-template='asset-generator']")`, "the templates");
    await browser.evaluate(`document.querySelector(".spawn [data-template='asset-generator']").click()`);
    await browser.until(`document.querySelector(".spawn input[name=assets]")`, "the assets field");
    await browser.evaluate(`(() => {
      const assets = document.querySelector(".spawn input[name=assets]");
      assets.value = ${JSON.stringify(assets)};
      assets.dispatchEvent(new Event("input", { bubbles: true }));
      const stage = document.querySelector(".spawn select[name=stage]");
      stage.value = "batch-a";
      stage.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await browser.evaluate(`document.querySelector("[data-action=spawn-create]").click()`);
    await browser.until(`document.querySelector("[data-action=spawn-dispatch]")`, "the Dispatch button");
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-spawn-browser-"));
    const store = join(root, "store");
    mkdirSync(store);
    mkdirSync(join(root, "applied"));
    writeFileSync(join(root, "broken.json"), "{ not json");
    writeFileSync(join(root, "secret"), SECRET);
    const fleet = join(root, "fleet");
    writeFileSync(
      fleet,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${join(root, "fleet.log")}'
case "$*" in
  "apply "*) while [ -e '${join(root, "hold")}' ]; do sleep 0.05; done; manifest='${join(root, "applied")}'/$(date +%s%N).json; cat > "$manifest.part"; if grep -q refused-asset "$manifest.part"; then rm "$manifest.part"; echo "error: Task/refused: spec.harness is missing, and the TaskConfig default gives none $(printf '%0400d' 0)" >&2; exit 1; fi; mv "$manifest.part" "$manifest"; echo '{}';;
  "list "*) echo '[]';;
  *) echo '{}';;
esac
`,
    );
    chmodSync(fleet, 0o755);
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        title: "Fixture",
        fleet: {
          command: [fleet],
          labels: { step: "thurcast.dev/step", asset: "thurcast.dev/asset" },
          orchestration: true,
          spawn: { harness: "worker-harness", workspace: ["git+https://example.test/tools.git#main"] },
          templates: { broken: join(root, "broken.json") },
          access: { secret_file: join(root, "secret") },
        },
      }),
    );
    ({ server, base } = await startDashboard(["--config", config, "--store", store]));
    browser = await Browser.launch(chromium as string);
    await browser.viewport({ name: "wide", width: 1440, height: 900, touch: false });
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
    });
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the three built-in templates show, and the chosen one shows what the agent starts with", async () => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    await browser.evaluate(`document.querySelector("[data-action=spawn-open]").click()`);
    await browser.until(`document.querySelectorAll(".spawn [data-template]").length >= 3`, "the templates");
    const labels = await browser.evaluate<string[]>(
      `[...document.querySelectorAll(".spawn [data-template] b")].map((b) => b.textContent.trim())`,
    );
    assert.deepEqual(labels.slice(0, 3), ["Asset generator", "Stage fixer", "QA reviewer"]);
    const context = await browser.evaluate<string>(`document.querySelector(".spawn-context").textContent`);
    assert.match(context, /thurcast skill/);
    assert.match(context, /default/);
    assert.match(context, /agent cap \$0\.00 per run/);
  });

  test("Create writes one Task, not dispatched, with the project, role, stage and asset labels", async () => {
    await spawn("chest, potion");
    assert.match(log(), /^apply --create-only -f -$/m);
    const [created] = applied();
    assert.equal(created.items.length, 1);
    const [task] = created.items;
    assert.equal(task.kind, "Task");
    assert.equal(task.spec.dispatch, false);
    assert.equal(task.spec.harness, "worker-harness");
    assert.deepEqual(task.spec.workspace, ["git+https://example.test/tools.git#main"]);
    assert.equal(task.metadata.labels["thurcast.dev/project"], "default");
    assert.equal(task.metadata.labels["thurcast.dev/role"], "Asset generator");
    assert.equal(task.metadata.labels["thurcast.dev/step"], "batch-a");
    assert.equal(task.metadata.labels["thurcast.dev/asset"], "chest,potion");
    assert.match(task.spec.brief, /thurcast skill/);
    assert.match(task.spec.brief, /--project default/);
    assert.match(task.spec.brief, /agent cap is \$0\.00 per run/);
    assert.match(task.metadata.name, /^[a-z0-9][a-z0-9.-]*$/);
  });

  test("Cancel deletes the Task it created", async () => {
    const name = applied().at(-1)?.items[0].metadata.name;
    await browser.evaluate(`document.querySelector("[data-action=spawn-cancel]").click()`);
    await eventually(() => log().includes(`delete task ${name}`), "the delete");
    assert.doesNotMatch(log(), /^apply -f -$/m);
  });

  test("Dispatch starts it", async () => {
    await spawn("lantern");
    const before = applied().length;
    await browser.evaluate(`document.querySelector("[data-action=spawn-dispatch]").click()`);
    await eventually(() => /^apply -f -$/m.test(log()) && applied().length > before, "the dispatch");
    const dispatched = applied().at(-1)?.items[0];
    assert.equal(dispatched?.spec.dispatch, true);
    assert.equal(dispatched?.metadata.labels["thurcast.dev/asset"], "lantern");
  });

  test("a start the server no longer holds clears the panel and names the Task left behind", async () => {
    await spawn("anvil");
    const name = applied().at(-1)?.items[0].metadata.name;
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(url).endsWith("/api/fleet/dispatch")
        ? Promise.resolve(new Response(JSON.stringify({ error: "no such start waiting" }), { status: 404 }))
        : real(url, init);
    })()`);
    await browser.evaluate(`document.querySelector("[data-action=spawn-dispatch]").click()`);
    await browser.until(`!document.querySelector("[data-action=spawn-dispatch]")`, "the panel to clear");
    assert.ok(name);
    const renamed = await browser.evaluate<string>(`document.querySelector("#spawn-name").value`);
    assert.notEqual(renamed, name);
    assert.match(renamed, /^asset-generator-[0-9a-f]{4}$/);
    await browser.until(
      `[...document.querySelectorAll(".toast")].some((t) => t.textContent.includes(${JSON.stringify(name)}))`,
      "a toast naming the Task",
    );
  });

  test("a request the dashboard never answers says so and frees the panel", async () => {
    await spawn("brazier");
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(url).endsWith("/api/fleet/dispatch") ? Promise.reject(new TypeError("offline")) : real(url, init);
    })()`);
    await browser.evaluate(`document.querySelector("[data-action=spawn-dispatch]").click()`);
    await browser.until(
      `[...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("No answer from the dashboard"))`,
      "a toast saying the dashboard did not answer",
    );
    await browser.until(`!document.querySelector("[data-action=spawn-dispatch]").disabled`, "the panel to unlock");
  });

  test("a template that needs a setting says which one and keeps Create off", async () => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(url).endsWith("/api/fleet/templates")
        ? real(url, init).then((res) => res.json()).then((data) => new Response(JSON.stringify({
            templates: data.templates.map((t) => (t.builtIn ? { ...t, needs: "fleet.spawn.workspace" } : t)),
          })))
        : real(url, init);
    })()`);
    await browser.evaluate(`document.querySelector("[data-action=spawn-open]").click()`);
    await browser.until(`document.querySelector("[data-action=spawn-create]")`, "the Create button");
    assert.equal(
      await browser.evaluate<boolean>(`document.querySelector("[data-action=spawn-create]").disabled`),
      true,
    );
    assert.match(
      await browser.evaluate<string>(`document.querySelector(".spawn-note").textContent`),
      /fleet\.spawn\.workspace/,
    );
  });

  test("when Fleet refuses the Task, its own reason reaches the page", async () => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    const answer = await browser.evaluate<{
      status: number;
      error: string;
    }>(`fetch(location.pathname.replace(/agents$/, "api/fleet/start"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Thurcast-Fleet": "1", "X-Thurcast-Secret": ${JSON.stringify(SECRET)} },
      body: JSON.stringify({ template: "asset-generator", variables: { name: "refused-one", stage: "batch-a", assets: "refused-asset" } }),
    }).then(async (res) => ({ status: res.status, error: (await res.json()).error }))`);
    assert.equal(answer.status, 502);
    assert.match(answer.error, /spec\.harness is missing/);
    assert.ok(answer.error.length < 300, `a reason of ${answer.error.length} characters`);
  });

  test("assets that are only commas are refused", async () => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    const status = await browser.evaluate<number>(`fetch(location.pathname.replace(/agents$/, "api/fleet/start"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Thurcast-Fleet": "1", "X-Thurcast-Secret": ${JSON.stringify(SECRET)} },
      body: JSON.stringify({ template: "asset-generator", variables: { name: "comma-only", stage: "batch-a", assets: ", ," } }),
    }).then((res) => res.status)`);
    assert.equal(status, 400);
  });

  test("typed in by hand, the panel creates on the first click and locks until Fleet answers", async () => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    await click("[data-action=spawn-open]");
    await browser.until(`document.querySelector(".spawn input[name=assets]")`, "the assets field");
    await click(".spawn input[name=assets]");
    await browser.type("mug");
    writeFileSync(join(root, "hold"), "");
    const before = applied().length;
    try {
      await click("[data-action=spawn-create]");
      await browser.until(
        `[...document.querySelectorAll(".spawn [data-template], .spawn [data-action=spawn-create], .spawn [data-action=spawn-close], .spawn input")].every((b) => b.disabled)`,
        "the panel to lock while Create runs",
      );
    } finally {
      rmSync(join(root, "hold"), { force: true });
    }
    await browser.until(`document.querySelector("[data-action=spawn-dispatch]")`, "the Dispatch button");
    assert.equal(applied().length, before + 1);
    assert.equal(applied().at(-1)?.items[0].metadata.labels["thurcast.dev/asset"], "mug");
    await click("[data-action=spawn-cancel]");
    await eventually(() => log().includes(`delete task ${applied().at(-1)?.items[0].metadata.name}`), "the delete");
  });

  test("an IME composition in the assets field outlasts a Fleet poll", async () => {
    await browser.open(`${base}/agents`, "document.querySelector('[data-action=spawn-open]')");
    await click("[data-action=spawn-open]");
    await browser.until(`document.querySelector(".spawn input[name=assets]")`, "the assets field");
    await click(".spawn input[name=assets]");
    const field = `document.querySelector(".spawn input[name=assets]")`;
    await browser.evaluate(`(() => { window.fieldAtStart = ${field}; })()`);
    for (const text of ["k", "ka", "kan"])
      await browser.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.ok(
      await browser.evaluate<boolean>(`window.fieldAtStart === ${field}`),
      "the field survives the composition",
    );
    await browser.send("Input.insertText", { text: "kanji" });
    await browser.until(
      `document.querySelector(".spawn-manifest").textContent.includes("kanji")`,
      "the preview after the commit",
    );
    assert.equal(await browser.evaluate<string>(`${field}.value`), "kanji");
    assert.ok(await browser.evaluate<boolean>(`document.activeElement === ${field}`), "the field keeps focus");
  });
});
