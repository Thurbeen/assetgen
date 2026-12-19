import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Browser, findChromium } from "./browser.ts";
import { fakeStream, parseFrames } from "./fleet-stream.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");
const TOKEN = "launch-token-for-terminal-tests";
const SHIFT = 8;
const CTRL = 2;
const TERMINAL = `document.querySelector(".fleet-dialog").terminal`;
const BUFFER = `(() => { const b = ${TERMINAL}.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join("\\n"); })()`;

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

describe("the interactive terminal in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  const task = (agentState: string) => [
    {
      metadata: { name: "lantern-review", labels: { "assetgen.dev/project": "default" } },
      status: { phase: "Running", sessionState: "Running", agentState },
    },
  ];
  const recorded = () =>
    existsSync(join(root, "stdin.bin")) ? parseFrames(readFileSync(join(root, "stdin.bin"))) : [];
  const typed = () =>
    recorded()
      .filter((f) => f.type === 0x81)
      .map((f) => f.payload)
      .join("");
  const escapes = () => typed().split("\x1b").length - 1;
  const sizes = () =>
    recorded()
      .filter((f) => f.type === 0x83)
      .map((f) => JSON.parse(f.payload) as { rows: number; cols: number });
  const focusIn = (selector: string) => `document.activeElement?.closest(${JSON.stringify(selector)})`;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetgen-terminal-browser-"));
    const store = join(root, "store");
    mkdirSync(store);
    writeJson(join(root, "tasks.json"), task("attention"));
    writeJson(join(root, "attach.json"), {
      stream: { argv: [process.execPath, fakeStream(root), join(root, "stdin.bin")] },
    });
    const fleet = join(root, "fleet");
    writeFileSync(
      fleet,
      `#!/bin/sh
case "$*" in
  "list task --json") cat '${join(root, "tasks.json")}';;
  "attach --json "*) cat '${join(root, "attach.json")}';;
  *) echo '[]';;
esac
`,
    );
    chmodSync(fleet, 0o755);
    const config = join(root, "dashboard.json");
    writeJson(config, { title: "Fixture", fleet: { command: [fleet], terminal_view: true } });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(
      process.execPath,
      [SERVER, "--config", config, "--store", store, "--host", "127.0.0.1", "--port", String(port)],
      { stdio: "ignore", env: { ...process.env, ASSETGEN_APP_TOKEN: TOKEN } },
    );
    for (let i = 0; i < 100; i++) {
      try {
        await fetch(`${base}/api/summary`);
        break;
      } catch {
        if (i === 99) throw new Error("the dashboard never answered");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    browser = await Browser.launch(chromium as string, [
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
    ]);
    await browser.viewport({ name: "wide", width: 1400, height: 900, touch: false });
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("assetgen-fleet-secret", ${JSON.stringify(TOKEN)})`,
    });
    await browser.open(`${base}/fleet`, "document.querySelector('.task')");
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("in the app the button says Terminal and the card shows what waits on you", async () => {
    const label = await browser.evaluate<string>(
      `document.querySelector("[data-action=fleet-terminal]").textContent.trim()`,
    );
    assert.equal(label, "Terminal");
    await browser.until(
      `/waits on you/i.test(document.querySelector(".task")?.textContent)`,
      "the attention badge on the card",
    );
  });

  test("it opens focused and typing reaches the session through its stream only", async () => {
    await browser.evaluate(`document.querySelector("[data-action=fleet-terminal]").click()`);
    await browser.until(`${TERMINAL}`, "the terminal to open");
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent.includes("Typing into lantern-review · Shift+Esc to leave")`,
      "the typing status",
    );
    await browser.until(`${focusIn(".fleet-terminal")}`, "the terminal to hold focus");
    await browser.until(
      `document.querySelector(".fleet-dialog")?.textContent.includes("lantern-review waits on you: a permission prompt. Answer in the terminal.")`,
      "the permission banner",
    );
    for (const key of ["h", "e", "l", "l", "o"]) await browser.key(key);
    await browser.key("Enter");
    await browser.until(`${BUFFER}.includes("hello")`, "hello echoed back");
    assert.equal(typed(), "hello\r");
    assert.equal(recorded()[0].type, 0x83);
  });

  test("resizing the window resizes the session", async () => {
    const first = sizes()[0];
    await browser.viewport({ name: "narrow", width: 900, height: 600, touch: false });
    await browser.until(`${TERMINAL}`, "the terminal to stay open");
    const start = Date.now();
    while (Date.now() - start < 8000 && !sizes().some((s) => s.cols < first.cols))
      await new Promise((r) => setTimeout(r, 50));
    assert.ok(sizes().at(-1) && (sizes().at(-1) as { cols: number }).cols < first.cols, JSON.stringify(sizes()));
  });

  test("Ctrl+Shift+C copies the selection", async () => {
    await browser.evaluate(
      `window.__copied = undefined; navigator.clipboard.writeText = (text) => { window.__copied = text; return Promise.resolve(); }; ${TERMINAL}.focus(); ${TERMINAL}.selectAll();`,
    );
    await browser.key("C", CTRL | SHIFT);
    await browser.until(`window.__copied !== undefined`, "the selection to be copied");
    const [copied, selection] = await browser.evaluate<string[]>(`[window.__copied, ${TERMINAL}.getSelection()]`);
    assert.ok(copied.includes("hello"), JSON.stringify(copied));
    assert.equal(copied, selection);
    await browser.evaluate(`${TERMINAL}.clearSelection()`);
  });

  test("losing the WebGL context leaves a working terminal", async () => {
    const rendering = `document.querySelector(".fleet-terminal .xterm-rows")`;
    const lost = await browser.evaluate<boolean>(
      `(() => { for (const canvas of document.querySelectorAll(".fleet-terminal canvas")) { const ext = canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context"); if (ext) { ext.loseContext(); return true; } } return false; })()`,
    );
    assert.equal(lost, true, "the WebGL renderer was active");
    await browser.until(rendering, "the DOM renderer to take over");
    await browser.evaluate(`${TERMINAL}.focus()`);
    await browser.key("z");
    await browser.until(`${BUFFER}.includes("z")`, "typed text echoed after the context loss");
    assert.ok(typed().endsWith("z"));
    await browser.until(`${rendering}.textContent.includes("thinking about lanterns")`, "the DOM renderer to draw");
  });

  test("a refused send is retried in order, with one toast", async () => {
    await browser.evaluate(`(() => {
      window.__toasts = 0;
      new MutationObserver((list) => { for (const m of list) for (const n of m.addedNodes) if (n.classList?.contains("toast")) window.__toasts++; }).observe(document.body, { childList: true, subtree: true });
      const real = window.fetch;
      let refused = 0;
      window.fetch = (url, init) => String(url).endsWith("/terminal/input") && refused++ < 2 ? Promise.resolve(new Response("{}", { status: 429 })) : real(url, init);
      window.__real = real;
    })()`);
    await browser.evaluate(`${TERMINAL}.focus()`);
    const before = typed().length;
    await browser.key("p");
    await browser.key("q");
    const start = Date.now();
    while (Date.now() - start < 8000 && !typed().slice(before).includes("pq"))
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(typed().slice(before), "pq");
    assert.equal(await browser.evaluate(`window.__toasts`), 1);
    await browser.evaluate(`window.fetch = window.__real`);
  });

  test("two quick Escapes reach the agent and never close the dialog", async () => {
    await browser.evaluate(
      `window.__prevented = []; document.querySelector(".fleet-dialog").addEventListener("keydown", (e) => { if (e.key === "Escape") window.__prevented.push(e.defaultPrevented); }, true);`,
    );
    const before = escapes();
    await browser.key("Escape");
    await browser.key("Escape");
    await browser.until(`document.querySelector(".fleet-dialog")`, "the dialog to stay open");
    const start = Date.now();
    while (Date.now() - start < 4000 && escapes() < before + 2) await new Promise((r) => setTimeout(r, 50));
    assert.equal(escapes(), before + 2);
    assert.deepEqual(await browser.evaluate(`window.__prevented`), [true, true]);
    assert.equal(await browser.evaluate<boolean>(`document.querySelector(".fleet-dialog").open`), true);
  });

  test("Escape reaches the agent and Shift+Escape leaves the terminal", async () => {
    await browser.key("Escape");
    await browser.until(`document.querySelector(".fleet-dialog")`, "the dialog to stay open");
    const start = Date.now();
    while (Date.now() - start < 4000 && escapes() < 3) await new Promise((r) => setTimeout(r, 50));
    assert.ok(typed().endsWith("\x1b"), JSON.stringify(typed()));
    await browser.key("Escape", SHIFT);
    await browser.until(`!${focusIn(".fleet-terminal")}`, "the terminal to lose focus");
    await browser.until(`document.activeElement?.matches("button[value=close]")`, "the Close button to hold focus");
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent.includes("Not focused · click to type")`,
      "the status",
    );
    assert.equal(escapes(), 3);
  });

  test("the banner goes away when the agent stops waiting", async () => {
    writeJson(join(root, "tasks.json"), task("working"));
    await browser.until(
      `document.querySelector(".fleet-dialog") && !/waits on you/.test(document.querySelector(".fleet-dialog").textContent)`,
      "the banner to clear",
      10_000,
    );
  });

  test("a vanished session stops typing and says why", async () => {
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(url).endsWith("/terminal/input") ? Promise.resolve(new Response("{}", { status: 404 })) : real(url, init);
    })()`);
    await browser.evaluate(`${TERMINAL}.focus()`);
    const before = typed();
    await browser.key("r");
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent === "Typing stopped: the session is gone · reopen the terminal"`,
      "the stop reason",
    );
    await browser.key("s");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(typed(), before);
  });
});
