import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { parseFrames, sharedStream } from "./fleet-stream.ts";

const SECRET = "secret-for-interaction-tests";
const HOST = "dashboard.test";
const FOCUS_GAINED = "\x1b[I";
const FOCUS_LOST = "\x1b[O";
const WHEEL_UP = "\x1b[<64;";
const SHIFT = 8;
const CTRL = 2;
const PHONE = { name: "phone", width: 390, height: 844, touch: true };
const PHONE_TURNED = { name: "phone-turned", width: 844, height: 390, touch: true };
const DESKTOP = { name: "desktop", width: 1440, height: 900, touch: false };
const WIDE_SESSION = { rows: 62, cols: 255 };
const OTHER_CLIENT = { rows: 50, cols: 200 };

const TERM = `document.querySelector(".agent-terminal").terminal`;
const PANE = ".agent-terminal .fleet-terminal";
const STATUS = `document.querySelector(".terminal-status")?.textContent`;
const MODE = `document.querySelector(".terminal-mode")?.textContent`;
const LINES = `(() => { const b = ${TERM}.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)); })()`;
const FOCUSED = `document.activeElement?.closest(${JSON.stringify(PANE)})`;

const chromium = findChromium();
const writeJson = (path: string, data: unknown) => {
  writeFileSync(`${path}.partial`, JSON.stringify(data));
  renameSync(`${path}.partial`, path);
};

type Size = { rows: number; cols: number };

describe("using an agent's terminal from a remote browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let server: ChildProcess;
  let port: number;
  let url: string;
  let browser: Browser;
  let args: string[];

  const frames = () => (existsSync(join(root, "stdin.bin")) ? parseFrames(readFileSync(join(root, "stdin.bin"))) : []);
  const payloads = (type: number) =>
    frames()
      .filter((f) => f.type === type)
      .map((f) => f.payload);
  const typed = () => payloads(0x81).join("");
  const keysTyped = () => typed().replaceAll(FOCUS_GAINED, "").replaceAll(FOCUS_LOST, "");
  const pastes = () => payloads(0x82);
  const claims = () =>
    payloads(0x83)
      .map((p) => JSON.parse(p) as Size)
      .filter((size) => size.cols > 0);
  const session = () => JSON.parse(readFileSync(join(root, "session.json"), "utf8")) as Size;
  const eventually = async (condition: () => boolean, what: () => string, ms = 8000) => {
    const end = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what()}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const reaches = (bytes: string) =>
    eventually(
      () => keysTyped().endsWith(bytes),
      () => `${JSON.stringify(bytes)} to reach the session, which got ${JSON.stringify(typed())}`,
    );
  const setSession = (alternate: boolean) => writeJson(join(root, "session.json"), { alternate, ...WIDE_SESSION });
  const anotherClientTakes = (size: Size) => writeJson(join(root, "other-client.json"), size);
  const giveSecret = async (value: string) => {
    await browser.until(`document.querySelector("dialog[open] input[name=secret]")`, "the secret dialog");
    await browser.until(`document.activeElement?.name === "secret"`, "the secret field to hold the focus");
    await browser.type(value);
    await browser.key("Enter");
  };
  const keepSecret = () => browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
  const openLive = async () => {
    await browser.open(url, "document.querySelector('.agent-terminal')");
    await keepSecret();
    await browser.open(url, "document.querySelector('.agent-terminal')?.terminal");
    await browser.until(`${MODE} === "live"`, "live input");
  };
  const fitted = async (what: string) => {
    const measure = `(() => {
      const term = ${TERM};
      const pane = document.querySelector(${JSON.stringify(PANE)});
      const room = getComputedStyle(pane.querySelector(".xterm"));
      const inner = {
        width: pane.clientWidth - parseFloat(room.paddingLeft) - parseFloat(room.paddingRight),
        height: pane.clientHeight - parseFloat(room.paddingTop) - parseFloat(room.paddingBottom),
      };
      const screen = document.querySelector(".agent-terminal .xterm-screen").getBoundingClientRect();
      return {
        cols: term.cols, rows: term.rows, font: term.options.fontSize,
        cell: { width: screen.width / term.cols, height: screen.height / term.rows },
        spare: { width: inner.width - screen.width, height: inner.height - screen.height },
        within: pane.getBoundingClientRect().right <= innerWidth + 1,
      };
    })()`;
    type Fit = {
      cols: number;
      rows: number;
      font: number;
      cell: { width: number; height: number };
      spare: { width: number; height: number };
      within: boolean;
    };
    const scrollbar = 14;
    let last: Fit | undefined;
    const good = (fit: Fit) =>
      fit.within &&
      fit.font >= 11 &&
      fit.spare.width >= 0 &&
      fit.spare.width <= scrollbar + fit.cell.width + 1 &&
      fit.spare.height >= 0 &&
      fit.spare.height <= fit.cell.height + 1 &&
      session().cols === fit.cols &&
      session().rows === fit.rows;
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      last = await browser.evaluate<Fit>(measure);
      if (good(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${what}: the terminal does not fill its pane: ${JSON.stringify({ last, session: session() })}`);
  };

  const start = async () => {
    const running = await startDashboard([...args, "--port", String(port)]);
    server = running.server;
    port = running.port;
    url = `http://${HOST}:${port}/agents?task=lantern-review`;
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-terminal-interact-"));
    const store = join(root, "store");
    mkdirSync(store);
    writeFileSync(join(root, "secret"), SECRET);
    setSession(true);
    writeJson(join(root, "tasks.json"), [
      {
        metadata: { name: "lantern-review", labels: { "thurcast.dev/project": "default" } },
        status: { phase: "Running", sessionState: "Running", agentState: "working" },
      },
    ]);
    writeJson(join(root, "attach.json"), { stream: { argv: [process.execPath, sharedStream(root), root] } });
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
    writeJson(config, {
      title: "Fixture",
      fleet: {
        command: [fleet],
        terminal_view: true,
        terminal_input: true,
        access: { secret_file: join(root, "secret") },
      },
    });
    args = ["--config", config, "--store", store, "--allowed-host", HOST];
    port = 0;
    await start();
    browser = await Browser.launch(chromium as string, { plainHttpHost: HOST });
  });

  beforeEach(async () => {
    setSession(true);
    rmSync(join(root, "stdin.bin"), { force: true });
    rmSync(join(root, "other-client.json"), { force: true });
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("a new browser is told it is locked and why, and one secret makes the terminal live and focused", async () => {
    await browser.open(url, "document.querySelector('.agent-terminal')");
    assert.equal(await browser.evaluate(`isSecureContext`), false, "the live page is plain HTTP too");
    await browser.until(`${MODE} === "locked"`, "the locked state");
    assert.match(await browser.evaluate<string>(STATUS), /dashboard secret/);
    await browser.clickAt(PANE);
    await browser.until(
      `document.querySelector("dialog[open]")?.textContent.includes("access.secret_file")`,
      "where to find the secret",
    );
    await giveSecret("wrong");
    await browser.until(`${MODE} === "locked" && /not accepted/.test(${STATUS})`, "the refusal");
    await browser.clickAt(PANE);
    await giveSecret(SECRET);
    await browser.until(`${MODE} === "live"`, "live input");
    await browser.until(FOCUSED, "the terminal to take the keys");
    await browser.key("h");
    await browser.key("i");
    await browser.key("Enter");
    await reaches("hi\r");
  });

  test("another tab needs no secret again, until the browser forgets it", async () => {
    const close = await browser.newTab();
    await browser.viewport(DESKTOP);
    await browser.open(url, "document.querySelector('.agent-terminal')");
    await browser.until(`${MODE} === "live"`, "live input in the new tab");
    await browser.evaluate(`document.querySelector("[data-action=terminal-forget]").click()`);
    await browser.until(`${MODE} === "locked"`, "the locked state after forgetting");
    assert.equal(await browser.evaluate(`localStorage.length + sessionStorage.length`), 0);
    await close();
  });

  test("a click makes the terminal take every key of the agent's TUI", async () => {
    await openLive();
    await browser.clickAt(PANE);
    await browser.until(FOCUSED, "focus after a click");
    const keys: [string, number, string][] = [
      ["a", 0, "a"],
      ["Enter", 0, "\r"],
      ["Escape", 0, "\x1b"],
      ["c", CTRL, "\x03"],
      ["ArrowUp", 0, "\x1b[A"],
      ["ArrowDown", 0, "\x1b[B"],
      ["ArrowRight", 0, "\x1b[C"],
      ["ArrowLeft", 0, "\x1b[D"],
      ["Tab", 0, "\t"],
      ["Tab", SHIFT, "\x1b[Z"],
    ];
    for (const [key, modifiers, bytes] of keys) {
      await browser.key(key, modifiers);
      await reaches(bytes);
    }
    assert.ok(await browser.evaluate(`Boolean(${FOCUSED})`), "Tab stays in the terminal");
  });

  test("Ctrl+V pastes several lines as one paste, and Ctrl+Shift+C copies over plain HTTP", async () => {
    await openLive();
    await fitted("before copying");
    await browser.evaluateAsAPerson(`(() => {
      const field = document.createElement("textarea");
      field.value = "first\\nsecond";
      document.body.append(field);
      field.select();
      document.execCommand("copy");
      field.remove();
    })()`);
    await browser.clickAt(PANE);
    await browser.key("v", CTRL, ["paste"]);
    await eventually(
      () => pastes().length === 1,
      () => `one paste, got ${JSON.stringify({ pastes: pastes(), typed: typed() })}`,
    );
    assert.equal(pastes()[0], "first\nsecond");
    assert.ok(!typed().includes("\x16"), "Ctrl+V itself is not sent");
    await browser.until(
      `${TERM}.buffer.active.type === "alternate" && ${TERM}.modes.mouseTrackingMode !== "none" && ${LINES}.some((line) => line.startsWith("row 1 "))`,
      "the agent's screen and its mouse mode, which both clear a selection when they arrive",
    );
    await browser.evaluate(`(() => {
      window.__copied = undefined;
      document.addEventListener("copy", (event) => { window.__copied = event.clipboardData.getData("text/plain"); });
      ${TERM}.selectAll();
    })()`);
    await browser.until(`${TERM}.hasSelection()`, "a selection");
    await browser.key("C", CTRL | SHIFT);
    await browser.until(`window.__copied?.includes("row 1")`, "the copied selection");
  });

  test("a full-screen agent is drawn on the alternate screen and the wheel reaches it", async () => {
    await openLive();
    await browser.until(`${LINES}.some((line) => line.startsWith("row 1 "))`, "the agent's screen");
    assert.equal(await browser.evaluate(`${TERM}.buffer.active.type`), "alternate");
    await fitted("on opening");
    await browser.until(
      `${TERM}.buffer.active.type === "alternate" && ${TERM}.buffer.active.length === ${TERM}.rows`,
      "the alternate screen without scrollback, once the fit's redraw has arrived",
    );
    await browser.wheel(PANE, -120);
    await eventually(
      () => typed().includes(WHEEL_UP),
      () => `a wheel report, got ${JSON.stringify(typed())}`,
    );
  });

  test("a session with history scrolls back with the wheel", async () => {
    setSession(false);
    await openLive();
    await browser.until(`${TERM}.buffer.active.baseY > 100`, "the history");
    await browser.wheel(PANE, -400);
    await browser.until(`${TERM}.buffer.active.viewportY < ${TERM}.buffer.active.baseY`, "the scrollback");
    assert.equal(typed(), "");
  });

  test("watching sends the session nothing: the page answers none of the agent's terminal queries", async () => {
    await openLive();
    await fitted("on opening");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(typed(), "");
  });

  test("the terminal fills its pane on opening and after every change of the pane", async () => {
    await openLive();
    const opened = await fitted("on opening");
    await browser.viewport({ ...DESKTOP, width: 1200, height: 700 });
    const smaller = await fitted("after a window resize");
    assert.ok(smaller.cols < opened.cols && smaller.rows < opened.rows);
    await browser.viewport(DESKTOP);
    await fitted("after the window grows back");
    await browser.evaluate(`document.querySelector("[data-action=terminal-wide]").click()`);
    await browser.until(`${TERM}.cols > ${opened.cols}`, "more columns at full width");
    await fitted("at full width");
    await browser.evaluate(`document.querySelector("[data-action=terminal-full]").click()`);
    await browser.until(`${TERM}.rows > ${opened.rows}`, "more rows in full screen");
    await fitted("in full screen");
    await browser.evaluate(`document.querySelector("[data-action=terminal-full]").click()`);
    await browser.evaluate(`document.querySelector("[data-action=terminal-wide]").click()`);
    await browser.until(`${TERM}.cols === ${opened.cols}`, "the docked size again");
    await fitted("docked again");
  });

  test("when another client takes the size the page follows readably, says so, and a click takes it back", async () => {
    await openLive();
    const mine = await fitted("on opening");
    anotherClientTakes(OTHER_CLIENT);
    await browser.until(`${TERM}.cols === ${OTHER_CLIENT.cols} && ${TERM}.rows === ${OTHER_CLIENT.rows}`, "its size");
    await browser.until(`/another client/i.test(${STATUS}) && /200×50/.test(${STATUS})`, "who sizes it");
    const before = claims().length;
    await browser.viewport({ ...DESKTOP, width: 1300 });
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(claims().length, before, "the page does not fight for the size");
    assert.ok((await browser.evaluate<number>(`${TERM}.options.fontSize`)) >= 9, "readable text");
    await browser.viewport(DESKTOP);
    await browser.clickAt(PANE);
    const again = await fitted("after the click");
    assert.deepEqual([again.cols, again.rows], [mine.cols, mine.rows]);
    anotherClientTakes(OTHER_CLIENT);
    await browser.until(`${TERM}.cols === ${OTHER_CLIENT.cols}`, "its size again");
    writeJson(join(root, "other-client.json"), { left: true });
    await fitted("after the other client left");
  });

  test("a dropped stream reconnects by itself, fitted and live, and replays no key", async () => {
    await openLive();
    await browser.clickAt(PANE);
    await browser.key("k");
    await reaches("k");
    server.kill();
    await browser.until(`${MODE} === "disconnected" && /again/.test(${STATUS})`, "the disconnected state");
    await browser.key("x");
    await start();
    await browser.until(`${MODE} === "live"`, "live input again", 15_000);
    await fitted("after a reconnect");
    await browser.until(FOCUSED, "the terminal to keep the focus");
    await browser.key("y");
    await reaches("y");
    assert.ok(!typed().includes("x"), "a key pressed while disconnected is not sent later");
  });

  test("a dropped stream keeps a half-typed line, and the next claim is not stuck behind a slow send", async () => {
    await openLive();
    await fitted("on opening");
    await browser.evaluate(`(() => {
      const field = document.querySelector(".terminal-line [name=line]");
      field.focus();
      field.value = "half a line";
      const real = window.fetch;
      window.fetch = (url, init) => {
        if (!String(url).endsWith("/terminal/input")) return real(url, init);
        window.fetch = real;
        return new Promise((resolve) => setTimeout(() => resolve(new Response("{}", { status: 429 })), 4000));
      };
    })()`);
    await browser.tap(`.agent-terminal-head`);
    await browser.evaluate(`document.querySelector(".xterm-helper-textarea").focus()`);
    await browser.key("q");
    await browser.evaluate(`document.querySelector(".terminal-line [name=line]").focus()`);
    server.kill();
    await browser.until(`${MODE} === "disconnected"`, "the disconnected state");
    setSession(true);
    await start();
    await browser.until(`${MODE} === "live"`, "live input again", 15_000);
    assert.equal(await browser.evaluate(`document.activeElement?.value`), "half a line");
    await fitted("after a reconnect during a slow send");
  });

  test("a reconnect in a window left for another client leaves it the size it took meanwhile", async () => {
    await openLive();
    await fitted("on opening");
    await browser.until(
      `${TERM}.buffer.active.getLine(0)?.translateToString().startsWith("row 1 ")`,
      "the first screen",
    );
    await browser.clickAt(PANE);
    await browser.until(FOCUSED, "focus after a click");
    await browser.evaluate(`document.hasFocus = () => false`);
    server.kill();
    await browser.until(`${MODE} === "disconnected"`, "the disconnected state");
    writeJson(join(root, "session.json"), { alternate: true, ...OTHER_CLIENT });
    const before = claims().length;
    await start();
    await browser.until(`${MODE} === "live" && /another client/i.test(${STATUS})`, "who sizes it", 15_000);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(claims().length, before);
    assert.equal(session().cols, OTHER_CLIENT.cols);
  });

  test("an agent with no session yet opens by itself once it has one", async () => {
    const attach = join(root, "attach.json");
    const stream = readFileSync(attach, "utf8");
    writeJson(attach, {});
    try {
      await browser.open(url, "document.querySelector('.agent-terminal')");
      await keepSecret();
      await browser.open(url, "document.querySelector('.agent-terminal')?.terminal");
      await browser.until(`/no running session · trying again/.test(${STATUS})`, "the reason");
    } finally {
      writeFileSync(attach, stream);
    }
    await browser.until(`${MODE} === "live"`, "live input", 15_000);
  });

  test("a text too large to send is kept, and no Enter goes without it", async () => {
    await openLive();
    await browser.evaluate(`(() => {
      const field = document.querySelector(".terminal-line [name=line]");
      field.value = "log line\\n".repeat(10000);
      field.form.requestSubmit();
    })()`);
    await browser.until(`/too large/.test(document.querySelector(".toast")?.textContent)`, "the reason");
    assert.ok(
      (await browser.evaluate<number>(`document.querySelector(".terminal-line [name=line]").value.length`)) > 0,
    );
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([typed(), pastes()], ["", []]);
  });

  test("a phone has a key bar, scrolls by touch and refits when turned", async () => {
    await browser.viewport(PHONE);
    await openLive();
    const upright = await fitted("on a phone");
    assert.ok(upright.cols >= 40, `${upright.cols} columns`);
    await browser.tap(PANE);
    await browser.until(FOCUSED, "focus after a tap");
    for (const [label, bytes] of [
      ["Esc", "\x1b"],
      ["Tab", "\t"],
      ["Shift+Tab", "\x1b[Z"],
      ["Ctrl+C", "\x03"],
      ["Up", "\x1b[A"],
      ["Down", "\x1b[B"],
      ["Left", "\x1b[D"],
      ["Right", "\x1b[C"],
      ["Enter", "\r"],
    ]) {
      await browser.tap(`.terminal-keys [aria-label="${label}"]`);
      await reaches(bytes);
    }
    assert.ok(await browser.evaluate(`Boolean(${FOCUSED})`), "the key bar keeps the keyboard open");
    await browser.evaluate(`(() => {
      const field = document.querySelector(".terminal-line [name=line]");
      field.value = "one\\ntwo";
      field.form.requestSubmit();
    })()`);
    await eventually(
      () => pastes().at(-1) === "one\ntwo" && frames().at(-1)?.payload === "\r",
      () => "the lines, then Enter",
    );
    const middle = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(PANE)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    await browser.drag(middle, { x: middle.x, y: middle.y + 120 });
    await eventually(
      () => typed().includes(WHEEL_UP),
      () => `a wheel report from the drag, got ${JSON.stringify(typed())}`,
    );
    await browser.viewport(PHONE_TURNED);
    await browser.until(`${TERM}.cols > ${upright.cols}`, "more columns once turned");
    await fitted("on a turned phone");
  });
});
