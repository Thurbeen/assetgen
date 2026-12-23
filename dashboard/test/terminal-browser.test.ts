import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { fakeStream, parseFrames } from "./fleet-stream.ts";

const TOKEN = "launch-token-for-terminal-tests";
const SHIFT = 8;
const CTRL = 2;
const TERMINAL = `document.querySelector(".agent-terminal").terminal`;
const DOCKED = `document.querySelector(".agent-terminal")?.terminal`;
const BUFFER = `(() => { const b = ${TERMINAL}.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join("\\n"); })()`;

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

describe("the interactive terminal in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  const task = (agentState: string) => [
    {
      metadata: { name: "lantern-review", labels: { "thurcast.dev/project": "default" } },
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
      .map((f) => JSON.parse(f.payload) as { rows: number; cols: number })
      .filter((size) => size.cols > 0);
  const eventually = async (condition: () => boolean, what: string, ms = 8000) => {
    const end = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const settle = () =>
    browser.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
  const stubInput = (reply: string) =>
    browser.evaluate(`(() => {
      window.__real ??= window.fetch;
      window.__inputPosts = 0;
      window.fetch = (url, init) => String(url).endsWith("/terminal/input") ? (window.__inputPosts++, ${reply}) : window.__real(url, init);
    })()`);
  const unstub = () => browser.evaluate(`window.fetch = window.__real ?? window.fetch`);
  const reopen = async () => {
    await browser.open(`${base}/agents`, DOCKED);
    await browser.until(`document.querySelector(".terminal-mode")?.textContent === "live"`, "typing");
    await browser.evaluate(`${TERMINAL}.focus()`);
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent.includes("Typing into")`,
      "the terminal to reopen",
    );
    await browser.until(focusIn(".fleet-terminal"), "the terminal to hold focus");
  };
  const focusIn = (selector: string) => `document.activeElement?.closest(${JSON.stringify(selector)})`;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-terminal-browser-"));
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
    ({ server, base } = await startDashboard(["--config", config, "--store", store], {
      env: { ...process.env, THURCAST_APP_TOKEN: TOKEN },
    }));
    browser = await Browser.launch(chromium as string, { webgl: true });
    await browser.viewport({ name: "wide", width: 1400, height: 900, touch: false });
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(TOKEN)})`,
    });
    await browser.open(`${base}/agents`, "document.querySelector('.agent-card')");
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("in the app the docked terminal is live and the agent shows what waits on you", async () => {
    await browser.until(`document.querySelector(".terminal-mode")?.textContent === "live"`, "typing on");
    await browser.until(`/asks you/.test(document.querySelector(".agent-card")?.textContent)`, "the card's state");
    await browser.until(
      `/waits on you/i.test(document.querySelector(".agent-detail")?.textContent)`,
      "the attention badge on the agent",
    );
  });

  test("focused, typing reaches the session through its stream only", async () => {
    await browser.until(`${TERMINAL}`, "the terminal to open");
    await browser.evaluate(`${TERMINAL}.focus()`);
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent.includes("Typing into lantern-review · Shift+Esc to leave")`,
      "the typing status",
    );
    await browser.until(`${focusIn(".fleet-terminal")}`, "the terminal to hold focus");
    await browser.until(
      `document.querySelector(".agent-terminal")?.textContent.includes("lantern-review waits on you: a permission prompt. Answer in the terminal.")`,
      "the permission banner",
    );
    for (const key of ["h", "e", "l", "l", "o"]) await browser.key(key);
    await browser.key("Enter");
    await browser.until(`${BUFFER}.includes("hello")`, "hello echoed back");
    await eventually(() => typed().endsWith("\r"), "the Enter key to reach the session");
    assert.equal(typed(), "hello\r");
    assert.equal(recorded()[0].type, 0x83);
  });

  test("resizing the window resizes the session", async () => {
    const first = sizes()[0];
    await browser.viewport({ name: "narrow", width: 900, height: 600, touch: false });
    await browser.until(`${TERMINAL}`, "the terminal to stay open");
    await eventually(() => sizes().some((s) => s.cols < first.cols), "a narrower resize frame");
    assert.ok(sizes().at(-1) && (sizes().at(-1) as { cols: number }).cols < first.cols, JSON.stringify(sizes()));
  });

  test("Ctrl+Shift+C copies the selection", async () => {
    await browser.evaluate(
      `window.__copied = undefined; document.addEventListener("copy", (event) => { window.__copied = event.clipboardData.getData("text/plain"); }); ${TERMINAL}.focus(); ${TERMINAL}.selectAll();`,
    );
    await browser.key("C", CTRL | SHIFT);
    await browser.until(`window.__copied !== undefined`, "the selection to be copied");
    const [copied, selection] = await browser.evaluate<string[]>(`[window.__copied, ${TERMINAL}.getSelection()]`);
    assert.ok(copied.includes("hello"), JSON.stringify(copied));
    assert.equal(copied, selection);
    await browser.evaluate(`${TERMINAL}.clearSelection()`);
  });

  test("losing the WebGL context leaves a working terminal", async (t) => {
    const available = await browser.evaluate<boolean>(`Boolean(document.createElement("canvas").getContext("webgl2"))`);
    if (!available) return t.skip("this Chromium offers no WebGL (SwiftShader is unavailable)");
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
      window.__toasts = [];
      new MutationObserver((list) => { for (const m of list) for (const n of m.addedNodes) if (n.classList?.contains("toast")) window.__toasts.push(n.textContent); }).observe(document.body, { childList: true, subtree: true });
    })()`);
    await stubInput(
      `window.__inputPosts <= 2 ? Promise.resolve(new Response("{}", { status: 429 })) : window.__real(url, init)`,
    );
    await browser.evaluate(`${TERMINAL}.focus()`);
    const before = typed().length;
    await browser.key("p");
    await browser.key("q");
    await eventually(() => typed().slice(before).includes("pq"), "the retried keys");
    assert.equal(typed().slice(before), "pq");
    assert.equal((await browser.evaluate<string[]>(`window.__toasts`)).length, 1);
    await unstub();
  });

  test("input past the buffer cap is dropped with one toast and typing carries on", async () => {
    const before = typed();
    await browser.evaluate(`${TERMINAL}.focus(); ${TERMINAL}.paste("x".repeat(70000))`);
    await browser.until(
      `window.__toasts.some((text) => text.includes("Typing paused: the session is not keeping up"))`,
      "the paused toast",
    );
    await settle();
    assert.equal(typed(), before);
    await browser.key("m");
    await eventually(() => typed() === `${before}m`, "typing to carry on");
  });

  test("two quick Escapes reach the agent and keep the terminal focused", async () => {
    const before = escapes();
    await browser.key("Escape");
    await browser.key("Escape");
    await eventually(() => escapes() >= before + 2, "two Escapes");
    assert.equal(escapes(), before + 2);
    await browser.until(focusIn(".fleet-terminal"), "the terminal to keep focus");
  });

  test("Escape reaches the agent and Shift+Escape leaves the terminal", async () => {
    await browser.key("Escape");
    await eventually(() => escapes() >= 3, "the Escape");
    assert.ok(typed().endsWith("\x1b"), JSON.stringify(typed()));
    await browser.key("Escape", SHIFT);
    await browser.until(`!${focusIn(".fleet-terminal")}`, "the terminal to lose focus");
    await browser.until(
      `document.activeElement?.matches(".agent-terminal-head")`,
      "the terminal's header to hold focus",
    );
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent.includes("Not focused · click to type")`,
      "the status",
    );
    assert.equal(escapes(), 3);
  });

  test("the banner goes away when the agent stops waiting", async () => {
    writeJson(join(root, "tasks.json"), task("working"));
    await browser.until(
      `document.querySelector(".agent-terminal") && !/waits on you/.test(document.querySelector(".agent-terminal").textContent)`,
      "the banner to clear",
      10_000,
    );
  });

  test("a refused input stops typing, says why and sends nothing twice", async () => {
    await reopen();
    await stubInput(`Promise.resolve(new Response("{}", { status: 400 }))`);
    const before = typed();
    await browser.key("r");
    await browser.until(
      `document.querySelector(".terminal-status")?.textContent === "Typing stopped: the terminal refused the input · Reconnect to type again"`,
      "the stop reason",
    );
    await browser.key("s");
    await settle();
    assert.equal(typed(), before);
    assert.equal(await browser.evaluate(`window.__inputPosts`), 1);
    await unstub();
  });

  for (const [name, reply] of [
    ["a stream the server no longer knows", `Promise.resolve(new Response("{}", { status: 404 }))`],
    ["a dropped connection", `Promise.reject(new TypeError("offline"))`],
  ]) {
    test(`${name} opens again by itself and sends nothing twice`, async () => {
      await reopen();
      await stubInput(reply);
      const before = typed();
      await browser.key("r");
      await browser.until(
        `document.querySelector(".terminal-status")?.textContent === "The connection dropped · trying again…"`,
        "the reason",
      );
      await browser.key("s");
      assert.equal(await browser.evaluate(`window.__inputPosts`), 1);
      await unstub();
      await browser.until(`document.querySelector(".terminal-mode")?.textContent === "live"`, "live input again");
      await browser.key("t");
      await eventually(() => typed().length > before.length, "typing to carry on");
      assert.equal(typed(), `${before}t`);
    });
  }

  test("a launch token kept under the previous release's storage key still opens a terminal", async () => {
    await browser.evaluate(
      `sessionStorage.removeItem("thurcast-fleet-secret"); sessionStorage.setItem("assetsmith-fleet-secret", ${JSON.stringify(TOKEN)})`,
    );
    await browser.open(`${base}/agents`, DOCKED);
    await browser.until(`document.querySelector(".terminal-mode")?.textContent === "live"`, "typing with the old key");
  });
});
