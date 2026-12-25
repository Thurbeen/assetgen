import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { fakeStream, parseFrames, tuiStream } from "./fleet-stream.ts";

const SECRET = "secret-for-agents-tests";
const PROJECT = "thurcast.dev/project";
const BUFFER = `(() => { const b = document.querySelector(".agent-terminal").terminal.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join("\\n"); })()`;

const chromium = findChromium();
const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

const TASKS = [
  {
    metadata: {
      name: "views-fixer",
      labels: { [PROJECT]: "default", "thurcast.dev/role": "Stage fixer", "thurcast.dev/step": "batch-a" },
    },
    status: { phase: "Running", sessionState: "Running", agentState: "working" },
  },
  {
    metadata: { name: "gone-agent", labels: { [PROJECT]: "default", "thurcast.dev/role": "Stage fixer" } },
    status: { phase: "Running", agentState: "idle" },
  },
  {
    metadata: { name: "loose-helper", labels: { "thurstack.dev/playbook": "feature" } },
    status: { phase: "Running", agentState: "working" },
  },
  {
    metadata: { name: "elsewhere-agent", labels: { [PROJECT]: "another-project" } },
    status: { phase: "Running", agentState: "working" },
  },
  {
    metadata: {
      name: "qa-pass",
      labels: { [PROJECT]: "default", "thurcast.dev/role": "QA reviewer", "thurcast.dev/asset": "lantern,rook" },
    },
    status: {
      phase: "Running",
      agentState: "idle",
      declared: [
        {
          kind: "Question",
          id: "gate-qa-g1",
          text: "The back view adds a handle. A pass it, B send it back. Recommend B.",
        },
      ],
    },
  },
];

async function fixture(root: string, typing: boolean, stream = fakeStream) {
  const store = join(root, "store");
  mkdirSync(store, { recursive: true });
  writeJson(join(root, "tasks.json"), TASKS);
  writeJson(join(root, "attach.json"), {
    stream: { argv: [process.execPath, stream(root), join(root, "stdin.bin")] },
  });
  writeJson(join(root, "gone.json"), {
    stream: { argv: [process.execPath, "-e", `process.stdout.write("\\x08\\0\\0\\0\\x02{}")`] },
  });
  writeFileSync(join(root, "secret"), SECRET);
  const fleet = join(root, "fleet");
  writeFileSync(
    fleet,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${join(root, "fleet.log")}'
case "$*" in
  "list task --json") cat '${join(root, "tasks.json")}';;
  "list changerequest --json") [ -e '${join(root, "slow")}' ] && sleep 0.4; echo '[]';;
  "attach --json gone-agent") cat '${join(root, "gone.json")}';;
  "attach --json "*) cat '${join(root, "attach.json")}';;
  "list "*) echo '[]';;
  *) echo '{}';;
esac
`,
  );
  chmodSync(fleet, 0o755);
  const config = join(root, "dashboard.json");
  writeJson(config, {
    title: "Fixture",
    fleet: {
      command: [fleet],
      labels: { step: "thurcast.dev/step", asset: "thurcast.dev/asset" },
      orchestration: true,
      terminal_view: true,
      terminal_input: typing,
      access: { secret_file: join(root, "secret") },
    },
  });
  return startDashboard(["--config", config, "--store", store]);
}

describe("the Agents page", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let readOnly: { server: ChildProcess; base: string };
  let typing: { server: ChildProcess; base: string };
  let tui: { server: ChildProcess; base: string };
  let watched: { server: ChildProcess; base: string };
  let browser: Browser;
  const log = (dir: string) => (existsSync(join(dir, "fleet.log")) ? readFileSync(join(dir, "fleet.log"), "utf8") : "");
  const eventually = async (condition: () => boolean, what: string, ms = 8000) => {
    const end = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-agents-browser-"));
    readOnly = await fixture(join(root, "read-only"), false);
    typing = await fixture(join(root, "typing"), true);
    tui = await fixture(join(root, "tui"), true, tuiStream);
    watched = await fixture(join(root, "watched"), false, tuiStream);
    browser = await Browser.launch(chromium as string, { webgl: true });
    await browser.viewport({ name: "wide", width: 1440, height: 900, touch: false });
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
    });
  });

  after(async () => {
    await browser?.close();
    readOnly?.server.kill();
    typing?.server.kill();
    tui?.server.kill();
    watched?.server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  const openForTyping = (base: string, task = "views-fixer") =>
    browser.open(`${base}/agents?task=${task}`, "document.querySelector('.agent-terminal .terminal-line textarea')");

  test("the list shows each agent with its role, and selecting one streams its screen in the page", async () => {
    await browser.open(`${readOnly.base}/agents`, "document.querySelector('.agent-card')");
    const names = await browser.evaluate<string[]>(
      `[...document.querySelectorAll("nav[aria-label=Agents] .agent-card")].map((card) => card.querySelector(".agent-name").textContent.trim())`,
    );
    assert.deepEqual(names, ["views-fixer", "gone-agent", "qa-pass"]);
    await browser.evaluate(`document.querySelector('.agent-card[data-task="qa-pass"]').click()`);
    await browser.until(`location.search === "?task=qa-pass"`, "the URL to name the agent");
    await browser.until(
      `document.querySelector(".agent-detail h2")?.textContent.includes("QA reviewer")`,
      "the detail",
    );
    await browser.until(`!document.querySelector("dialog.fleet-dialog")`, "no terminal dialog");
    await browser.until(`document.querySelector(".agent-terminal")?.terminal`, "the docked terminal");
    await browser.until(`${BUFFER}.includes("thinking about lanterns")`, "the agent's screen");
    assert.match(log(join(root, "read-only")), /^attach --json qa-pass$/m);
  });

  test("Tasks with no project label wait in a collapsed Other agents group, and one opens like any agent", async () => {
    await browser.open(`${readOnly.base}/agents`, "document.querySelector('.agent-others')");
    const group = await browser.evaluate<{ open: boolean; summary: string; names: string[] }>(`(() => {
      const group = document.querySelector(".agent-others");
      return {
        open: group.open,
        summary: group.querySelector("summary").textContent.trim(),
        names: [...group.querySelectorAll(".agent-card .agent-name")].map((n) => n.textContent.trim()),
      };
    })()`);
    assert.deepEqual(group, { open: false, summary: "Other agents (1)", names: ["loose-helper"] });
    assert.equal(await browser.evaluate<boolean>(`document.body.textContent.includes("elsewhere-agent")`), false);
    assert.doesNotMatch(log(join(root, "read-only")), /^attach --json loose-helper$/m);
    await browser.evaluate(`document.querySelector(".agent-others summary").click()`);
    const tasks = TASKS.map((t) =>
      t.metadata.name === "loose-helper" ? { ...t, status: { ...t.status, agentState: "idle" } } : t,
    );
    writeJson(join(root, "read-only", "tasks.json"), tasks);
    await browser.until(
      `/idle/.test(document.querySelector('.agent-card[data-task="loose-helper"]').textContent)`,
      "the refresh",
      10_000,
    );
    assert.equal(await browser.evaluate<boolean>(`document.querySelector(".agent-others").open`), true);
    writeJson(join(root, "read-only", "tasks.json"), TASKS);
    await browser.evaluate(`document.querySelector('.agent-others .agent-card[data-task="loose-helper"]').click()`);
    await browser.until(`location.search === "?task=loose-helper"`, "the URL to name the agent");
    await browser.until(`document.querySelector(".agent-others").open`, "the group to stay open on its selected agent");
    await browser.until(`document.querySelector(".agent-terminal")?.terminal`, "the docked terminal");
    await browser.until(`${BUFFER}.includes("thinking about lanterns")`, "the agent's screen");
    assert.match(log(join(root, "read-only")), /^attach --json loose-helper$/m);
  });

  test("another agent takes typing like any agent, and offers no message, pause or wake", async () => {
    await openForTyping(typing.base, "loose-helper");
    assert.equal(
      await browser.evaluate<number>(`document.querySelectorAll(".agent-detail [data-action^=fleet-]").length`),
      0,
    );
    await browser.evaluate(`(() => {
      const input = document.querySelector(".agent-terminal .terminal-line textarea");
      input.value = "hello there";
      input.form.requestSubmit();
    })()`);
    const typed = () =>
      existsSync(join(root, "typing", "stdin.bin"))
        ? parseFrames(readFileSync(join(root, "typing", "stdin.bin")))
            .filter((f) => f.type === 0x81)
            .map((f) => f.payload)
            .join("")
        : "";
    await eventually(() => typed().includes("hello there\r"), "the typed line");
  });

  test("with terminal_input off there is no input field and the terminal says it is read-only", async () => {
    await browser.open(`${readOnly.base}/agents?task=qa-pass`, "document.querySelector('.agent-terminal')?.terminal");
    await browser.until(
      `document.querySelector(".agent-terminal .terminal-mode")?.textContent.includes("read-only")`,
      "the mode",
    );
    assert.equal(
      await browser.evaluate<boolean>(
        `Boolean(document.querySelector(".agent-terminal input, .agent-terminal .terminal-line, .agent-terminal textarea:not(.xterm-helper-textarea)"))`,
      ),
      false,
    );
    assert.match(
      await browser.evaluate<string>(`document.querySelector(".agent-terminal .terminal-status").textContent`),
      /terminal_input is off/,
    );
  });

  test("the agent's stage and assets link to their pages", async () => {
    await browser.open(`${readOnly.base}/agents?task=qa-pass`, "document.querySelector('.agent-detail')");
    const assets = await browser.evaluate<string[]>(
      `[...document.querySelectorAll(".agent-detail .agent-links a")].map((a) => a.textContent.trim())`,
    );
    assert.deepEqual(assets, ["lantern", "rook"]);
    await browser.open(`${readOnly.base}/agents?task=views-fixer`, "document.querySelector('.agent-detail')");
    const stage = await browser.evaluate<string>(`document.querySelector(".agent-detail .agent-links a").textContent`);
    assert.match(stage, /Batch A: concept and views/);
  });

  test("the open question shows with answer buttons, and accepting the recommendation answers it through Fleet", async () => {
    await browser.open(`${readOnly.base}/agents?task=qa-pass`, "document.querySelector('.agent-question')");
    const question = await browser.evaluate<string>(`document.querySelector(".agent-question").textContent`);
    assert.match(question, /The back view adds a handle/);
    await browser.evaluate(`document.querySelector("[data-action=agent-accept]").click()`);
    await browser.confirm("the answer");
    await eventually(() => /^send qa-pass --answers gate-qa-g1 -- /m.test(log(join(root, "read-only"))), "the answer");
    assert.ok(await browser.evaluate<boolean>(`Boolean(document.querySelector("[data-action=fleet-answer]"))`));
  });

  test("pause and wake go through Fleet", async () => {
    await browser.open(
      `${readOnly.base}/agents?task=views-fixer`,
      "document.querySelector('[data-action=fleet-pause]')",
    );
    await browser.evaluate(`document.querySelector("[data-action=fleet-pause]").click()`);
    await eventually(() => /^pause views-fixer$/m.test(log(join(root, "read-only"))), "the pause");
  });

  test("what the agent may do and what it is refused is read from the settings", async () => {
    await browser.open(`${readOnly.base}/agents?task=views-fixer`, "document.querySelector('.agent-access')");
    const access = await browser.evaluate<string>(`document.querySelector(".agent-access").textContent`);
    assert.match(access, /It may/);
    assert.match(access, /It is refused/);
    assert.match(access, /rentals are off/);
  });

  test("with rentals on, the page says that the cap holds each machine and not what an agent queues", async () => {
    const settings = join(root, "read-only", "store", "_pipeline", "settings.json");
    mkdirSync(join(settings, ".."), { recursive: true });
    for (const [agentCap, may, refused] of [
      [
        0.5,
        /rent a machine projected to cost \$0\.50 or less/,
        /a machine projected to cost over the \$0\.50 agent cap/,
      ],
      [0, /queue work that rents a GPU, for a person to start/, /any rented machine: the agent cap is \$0\.00/],
    ] as const) {
      writeJson(settings, { version: 2, rentals: { enabled: true, ceiling: 5, agentCap } });
      await browser.open(`${readOnly.base}/agents?task=views-fixer`, "document.querySelector('.agent-access')");
      const access = await browser.evaluate<string>(`document.querySelector(".agent-access").textContent`);
      assert.match(access, may);
      assert.match(access, refused);
      assert.doesNotMatch(access, /409/);
    }
    rmSync(settings);
  });

  test("an agent at work on a stage of the recipe is named there, with a link to the Agents page", async () => {
    const chip = `document.querySelector('.recipe .agent-chip[href$="task=views-fixer"]')`;
    await browser.open(`${readOnly.base}/pipeline`, chip);
    assert.equal(await browser.evaluate<string>(`${chip}.textContent.trim()`), "by views-fixer");
    assert.match(await browser.evaluate<string>(`${chip}.getAttribute("href")`), /\/agents\?task=views-fixer$/);
  });

  test("the stage on an agent's card opens the recipe at that stage", async () => {
    const link = `document.querySelector('a[href*="/pipeline#stage-"]')`;
    await browser.open(`${readOnly.base}/agents?task=views-fixer`, link);
    await browser.evaluate(`${link}.click()`);
    await browser.until(`document.querySelector('.recipe[open] [id="' + location.hash.slice(1) + '"]')`, "the stage");
  });

  test("with terminal_input on, a line typed in the field reaches the session", async () => {
    await openForTyping(typing.base);
    await browser.evaluate(`(() => {
      const input = document.querySelector(".agent-terminal .terminal-line textarea");
      input.value = "status";
      input.form.requestSubmit();
    })()`);
    const typed = () =>
      existsSync(join(root, "typing", "stdin.bin"))
        ? parseFrames(readFileSync(join(root, "typing", "stdin.bin")))
            .filter((f) => f.type === 0x81)
            .map((f) => f.payload)
            .join("")
        : "";
    await eventually(() => typed().includes("status\r"), "the typed line");
  });

  const sentWhileWatching = () => parseFrames(readFileSync(join(root, "watched", "stdin.bin")));
  const TERM = `document.querySelector(".agent-terminal").terminal`;

  test("a read-only caller sees the session's whole TUI at the session's size inside the dock, and never sizes the session", async () => {
    await browser.open(
      `${watched.base}/agents?task=views-fixer`,
      "document.querySelector('.agent-terminal')?.terminal",
    );
    await browser.until(`${BUFFER}.includes("Welcome to the agent")`, "the agent's screen");
    await browser.until(`${TERM}.cols === 150 && ${TERM}.rows === 20`, "the size another client gave the session");
    await new Promise((r) => setTimeout(r, 1500));
    const drawn = await browser.evaluate<{
      alternate: boolean;
      coloured: boolean;
      inside: boolean;
      typingOn: boolean;
    }>(`(() => {
      const term = ${TERM};
      const line = term.buffer.active.getLine(0);
      const dock = document.querySelector(".agent-terminal .fleet-terminal").getBoundingClientRect();
      const screen = document.querySelector(".agent-terminal .xterm-screen").getBoundingClientRect();
      return {
        alternate: term.buffer.active.type === "alternate",
        coloured: Boolean(line.getCell(0).getFgColorMode()),
        inside: screen.right <= dock.right + 1 && screen.bottom <= dock.bottom + 1 && dock.right <= innerWidth,
        typingOn: !term.options.disableStdin,
      };
    })()`);
    assert.deepEqual(drawn, { alternate: true, coloured: true, inside: true, typingOn: false });
    assert.deepEqual(
      sentWhileWatching().map((f) => [f.type, JSON.parse(f.payload)]),
      [[0x83, { rows: 0, cols: 0 }]],
      "only the opening frame, which asks Fleet for its first screen at the session's own size",
    );
  });

  test("the terminal goes full width beside a hidden list, and back", async () => {
    await browser.open(`${tui.base}/agents?task=views-fixer`, "document.querySelector('[data-action=terminal-wide]')");
    const width = () =>
      browser.evaluate<number>(`document.querySelector(".agent-terminal").getBoundingClientRect().width`);
    const docked = await width();
    await browser.evaluate(`document.querySelector("[data-action=terminal-wide]").click()`);
    await browser.until(
      `document.querySelector(".agent-terminal").getBoundingClientRect().width > ${docked} + 200`,
      "full width",
    );
    await browser.evaluate(`document.querySelector("[data-action=terminal-wide]").click()`);
    await browser.until(
      `document.querySelector(".agent-terminal").getBoundingClientRect().width < ${docked} + 2`,
      "docked again",
    );
  });

  test("full screen fills the window and stays there across the list's refreshes", async () => {
    await browser.open(`${tui.base}/agents?task=views-fixer`, "document.querySelector('[data-action=terminal-full]')");
    await browser.evaluate(`document.querySelector("[data-action=terminal-full]").click()`);
    const fills = `(() => { const r = document.querySelector(".agent-terminal").getBoundingClientRect(); return r.width === innerWidth && r.height === innerHeight; })()`;
    await browser.until(fills, "full screen");
    await new Promise((r) => setTimeout(r, 3500));
    assert.equal(await browser.evaluate<boolean>(fills), true);
    await browser.evaluate(`document.querySelector('.agent-card[data-task="qa-pass"]').click()`);
    await browser.until(
      `document.querySelector(".agent-terminal")?.getAttribute("aria-label")?.includes("qa-pass")`,
      "the next agent",
    );
    assert.equal(await browser.evaluate<boolean>(fills), false, "another agent opens docked");
    await browser.evaluate(`document.querySelector("[data-action=terminal-full]").click()`);
    await browser.until(fills, "full screen again");
    await browser.evaluate(`document.querySelector("[data-action=terminal-full]").click()`);
    await browser.until(`!${fills}`, "docked again");
  });

  test("a stream that ends says so, and Reconnect opens it again", async () => {
    const attaches = () =>
      log(join(root, "read-only"))
        .split("\n")
        .filter((l) => l === "attach --json gone-agent").length;
    const before = attaches();
    await browser.open(`${readOnly.base}/agents?task=gone-agent`, "document.querySelector('.agent-terminal')");
    await browser.until(
      `document.querySelector(".agent-terminal .terminal-mode")?.textContent.includes("disconnected")`,
      "the disconnected header",
    );
    const end = Date.now() + 10_000;
    while (attaches() < before + 2) {
      if (Date.now() > end) throw new Error("timed out waiting for a second attach");
      await browser.evaluate(`document.querySelector("[data-action=terminal-reconnect]")?.click()`);
      await new Promise((r) => setTimeout(r, 300));
    }
    await browser.until(`document.activeElement?.matches(".agent-terminal-head")`, "focus on the new terminal");
  });

  test("switching agents again and again closes each stream, so the next one still opens", async () => {
    await browser.open(
      `${readOnly.base}/agents?task=views-fixer`,
      "document.querySelector('.agent-terminal')?.terminal",
    );
    for (let i = 0; i < 6; i++) {
      const task = i % 2 ? "views-fixer" : "qa-pass";
      await browser.evaluate(`document.querySelector('.agent-card[data-task="${task}"]').click()`);
      await browser.until(
        `document.querySelector(".agent-terminal")?.getAttribute("aria-label") === "Terminal of ${task}"`,
        task,
      );
    }
    await browser.evaluate(`document.querySelector('a[data-nav][href$="/pipeline"]').click()`);
    await browser.until(`!document.querySelector(".agent-terminal")`, "the terminal to close off the page");
    await browser.evaluate(`history.back()`);
    await browser.until(`document.querySelector(".agent-terminal")?.terminal`, "the terminal back");
    await browser.until(`${BUFFER}.includes("thinking about lanterns")`, "the screen after many switches");
  });

  test("a re-render keeps the line field's focus and text", async () => {
    await openForTyping(typing.base);
    await browser.evaluate(
      `(() => { const input = document.querySelector(".terminal-line textarea"); input.focus(); input.value = "half a line"; })()`,
    );
    const tasks = TASKS.map((t) =>
      t.metadata.name === "views-fixer" ? { ...t, status: { ...t.status, agentState: "idle" } } : t,
    );
    writeJson(join(root, "typing", "tasks.json"), tasks);
    await browser.until(
      `/idle/.test(document.querySelector('.agent-card[data-task="views-fixer"]').textContent)`,
      "the re-render",
      10_000,
    );
    assert.equal(await browser.evaluate<string>(`document.activeElement?.value`), "half a line");
  });

  test("viewers that leave while the server still looks the Task up release their terminal", async () => {
    const dir = join(root, "read-only");
    await browser.open(
      `${readOnly.base}/agents?task=views-fixer`,
      "document.querySelector('.agent-terminal')?.terminal",
    );
    const lookups = () =>
      log(dir)
        .split("\n")
        .filter((line) => line === "list changerequest --json").length;
    writeFileSync(join(dir, "slow"), "");
    try {
      for (let i = 0; i < 6; i++) {
        const task = i % 2 ? "views-fixer" : "qa-pass";
        const before = lookups();
        await browser.evaluate(`document.querySelector('.agent-card[data-task="${task}"]').click()`);
        await eventually(() => lookups() > before, "the server to look the Task up");
      }
    } finally {
      rmSync(join(dir, "slow"), { force: true });
    }
    await browser.evaluate(`document.querySelector('.agent-card[data-task="qa-pass"]').click()`);
    await browser.until(
      `document.querySelector(".agent-terminal")?.getAttribute("aria-label") === "Terminal of qa-pass"`,
      "qa-pass",
    );
    await browser.until(`${BUFFER}.includes("thinking about lanterns")`, "the screen after leaving mid-lookup", 10_000);
  });

  test("reloading the page five times releases each terminal", async () => {
    for (let i = 0; i < 5; i++) {
      await browser.open(
        `${readOnly.base}/agents?task=views-fixer`,
        "document.querySelector('.agent-terminal')?.terminal",
      );
      await browser.until(`${BUFFER}.includes("thinking about lanterns")`, `the screen on load ${i + 1}`);
    }
  });
});
