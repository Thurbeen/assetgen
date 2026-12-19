import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import { caller, identityOf } from "../src/orchestrate.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");
const SECRET = "s3cret-for-tests";
const LOGIN = "someone@example.test";

const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

function frame(type: number, payload: string | Buffer): Buffer {
  const body = Buffer.from(payload);
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function fakeStream(root: string): string {
  const script = join(root, "stream.mjs");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
const record = process.argv[2];
const frame = (type, payload) => { const body = Buffer.from(payload); const head = Buffer.alloc(5); head.writeUInt8(type, 0); head.writeUInt32BE(body.length, 1); return Buffer.concat([head, body]); };
let sent = false;
process.stdin.on("data", (chunk) => {
  appendFileSync(record, chunk);
  if (sent) return;
  sent = true;
  process.stdout.write(frame(1, JSON.stringify({ version: 1, capabilities: ["snapshot"] })));
  process.stdout.write(frame(2, JSON.stringify({ cols: 80, rows: 2, cursor: [0, 1], normal: ["agent ready"], alternate: null })));
  process.stdout.write(frame(3, "thinking about lanterns\\r\\n"));
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  return script;
}

function fakeFleet(root: string): string {
  writeJson(join(root, "tasks.json"), [
    {
      metadata: { name: "lantern-review", labels: { "assetgen.dev/project": "default" } },
      status: { phase: "Running", declared: [{ kind: "Question", id: "gate-glow-g1", text: "Keep the glow?" }] },
    },
    { metadata: { name: "stranger-task" }, status: { phase: "Running" } },
    {
      metadata: { name: "neighbour-task", labels: { "assetgen.dev/project": "elsewhere" } },
      status: { phase: "Running" },
    },
  ]);
  writeJson(join(root, "crs.json"), []);
  writeJson(join(root, "attach.json"), {
    stream: { argv: [process.execPath, fakeStream(root), join(root, "stdin.bin")] },
  });
  const fleet = join(root, "fleet");
  writeFileSync(
    fleet,
    `#!/bin/sh
printf '%s\\0' "$@" >> '${join(root, "calls")}'
printf '\\n' >> '${join(root, "calls")}'
case "$*" in
  "list task --json") cat '${join(root, "tasks.json")}';;
  "list changerequest --json") cat '${join(root, "crs.json")}';;
  "attach --json "*|"attach --wake --json "*) [ $# -le 4 ] && cat '${join(root, "attach.json")}' || exit 2;;
  "pause "*) [ $# -eq 2 ] || exit 2;;
  "delete task "*) [ $# -eq 3 ] || exit 2;;
  "send "*" -- "*) ;;
  "apply --create-only -f -")
    input=$(cat); printf '%s\\n' "$input" >> '${join(root, "applied")}'
    case "$input" in *review-taken*) exit 5;; esac;;
  "apply -f -")
    input=$(cat); printf '%s\\n' "$input" >> '${join(root, "applied")}'
    case "$input" in *review-broken*) exit 1;; esac;;
  *) echo "fake fleet: unexpected arguments: $*" >&2; exit 2;;
esac
`,
  );
  chmodSync(fleet, 0o755);
  return fleet;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function startDashboard(config: string, store: string): Promise<{ base: string; server: ChildProcess }> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(
    process.execPath,
    [SERVER, "--config", config, "--store", store, "--host", "127.0.0.1", "--port", String(port)],
    { stdio: "ignore" },
  );
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/summary`);
      return { base, server };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("the dashboard never answered");
}

const calls = (root: string): string[][] =>
  existsSync(join(root, "calls"))
    ? readFileSync(join(root, "calls"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\0").filter(Boolean))
    : [];

const actions = (root: string) => calls(root).filter((argv) => argv[0] !== "list");

describe("who may act", () => {
  const control = {
    orchestration: true,
    terminal: true,
    templates: {},
    logins: [LOGIN],
    secretFile: undefined,
    actionsPerMinute: 20,
  };
  const request = (remoteAddress: string, login: string) =>
    ({ headers: { "tailscale-user-login": login }, socket: { remoteAddress } }) as unknown as IncomingMessage;

  test("a tailnet login is trusted only on a loopback connection, where tailscale serve connects from", () => {
    assert.equal(caller(request("127.0.0.1", LOGIN), control), LOGIN);
    assert.equal(caller(request("100.64.0.7", LOGIN), control), undefined);
    assert.equal(caller(request("127.0.0.1", "stranger@example.test"), control), undefined);
  });

  test("the desktop app's launch token acts as the app, and only that token", () => {
    const withToken = (secret: string) =>
      ({
        headers: { "x-assetgen-secret": secret },
        socket: { remoteAddress: "127.0.0.1" },
      }) as unknown as IncomingMessage;
    const app = { ...control, appToken: "launch-token-for-tests" };
    assert.equal(caller(withToken("launch-token-for-tests"), app), "app");
    assert.equal(caller(withToken("another-token"), app), undefined);
    assert.equal(caller(withToken("launch-token-for-tests"), control), undefined);
    assert.equal(identityOf(app), "app-or-tailnet");
  });
});

describe("Fleet orchestration, off by default", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetgen-orchestrate-off-"));
    const store = join(root, "store");
    mkdirSync(store);
    const config = join(root, "dashboard.json");
    writeJson(config, { title: "Fixture", fleet: { command: [fakeFleet(root)] } });
    ({ base, server } = await startDashboard(config, store));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("with orchestration and the terminal view unset, every action and the terminal answer 404 and Fleet is never called", async () => {
    const summary = (await (await fetch(`${base}/api/summary`)).json()) as { fleetControl: unknown };
    assert.deepEqual(summary.fleetControl, { orchestration: false, terminal: false, identity: "none" });
    for (const path of ["send", "pause", "wake", "start", "dispatch", "cancel"]) {
      const res = await fetch(`${base}/api/fleet/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-assetgen-secret": SECRET },
        body: JSON.stringify({ task: "lantern-review", text: "hi" }),
      });
      assert.equal(res.status, 404, path);
    }
    assert.equal((await fetch(`${base}/api/fleet/templates`)).status, 404);
    assert.equal((await fetch(`${base}/api/fleet/terminal?task=lantern-review`)).status, 404);
    assert.deepEqual(actions(root), []);
  });
});

describe("Fleet orchestration, switched on", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;

  const post = (path: string, body: unknown, headers: Record<string, string> = { "x-assetgen-secret": SECRET }) =>
    fetch(`${base}/api/fleet/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetgen-fleet": "1", ...headers },
      body: JSON.stringify(body),
    });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetgen-orchestrate-on-"));
    const store = join(root, "store");
    mkdirSync(store);
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeJson(join(root, "review-step.json"), {
      budget: "about one review session",
      variables: ["asset"],
      tasks: [
        {
          apiVersion: "fleet/v1alpha1",
          kind: "Task",
          metadata: { name: "review-{{asset}}" },
          spec: {
            harness: "claude",
            model: "example-model",
            pauseAfterMs: 600000,
            brief: "Review {{asset}}.",
            workspace: ["file:///tmp/example"],
            dispatch: true,
          },
        },
      ],
    });
    const config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      fleet: {
        command: [fakeFleet(root)],
        orchestration: true,
        terminal_view: true,
        templates: { "review step": join(root, "review-step.json") },
        access: { secret_file: join(root, "secret"), tailnet_logins: [LOGIN] },
        audit: join(root, "audit.jsonl"),
        actions_per_minute: 1000,
      },
    });
    ({ base, server } = await startDashboard(config, store));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the summary says what is switched on and how a caller proves who they are", async () => {
    const summary = (await (await fetch(`${base}/api/summary`)).json()) as { fleetControl: unknown };
    assert.deepEqual(summary.fleetControl, { orchestration: true, terminal: true, identity: "tailnet-or-secret" });
  });

  test("an action without the secret or an allowed tailnet login is refused and runs nothing", async () => {
    const before = actions(root).length;
    assert.equal((await post("pause", { task: "lantern-review" }, {})).status, 401);
    assert.equal((await post("pause", { task: "lantern-review" }, { "x-assetgen-secret": "wrong" })).status, 401);
    assert.equal(
      (await post("pause", { task: "lantern-review" }, { "tailscale-user-login": "stranger@example.test" })).status,
      401,
    );
    assert.equal(actions(root).length, before);
  });

  test("a cross-origin action is refused", async () => {
    const res = await post(
      "pause",
      { task: "lantern-review" },
      { "x-assetgen-secret": SECRET, origin: "https://evil.test" },
    );
    assert.equal(res.status, 403);
  });

  test("an allowed tailnet login from tailscale serve on loopback may act", async () => {
    const res = await post("pause", { task: "lantern-review" }, { "tailscale-user-login": LOGIN });
    assert.equal(res.status, 200);
    assert.deepEqual(actions(root).at(-1), ["pause", "lantern-review"]);
  });

  test("answer, message, pause and wake run the fixed fleet commands with the text as one argument", async () => {
    assert.equal(
      (await post("send", { task: "lantern-review", text: "Yes, keep it.", answers: "gate-glow-g1" })).status,
      200,
    );
    assert.deepEqual(actions(root).at(-1), [
      "send",
      "lantern-review",
      "--answers",
      "gate-glow-g1",
      "--",
      "Yes, keep it.",
    ]);
    assert.equal((await post("send", { task: "lantern-review", text: "--help; rm -rf /" })).status, 200);
    assert.deepEqual(actions(root).at(-1), ["send", "lantern-review", "--", "--help; rm -rf /"]);
    assert.equal((await post("pause", { task: "lantern-review" })).status, 200);
    assert.deepEqual(actions(root).at(-1), ["pause", "lantern-review"]);
    assert.equal((await post("wake", { task: "lantern-review" })).status, 200);
    assert.deepEqual(actions(root).at(-1), ["attach", "--wake", "--json", "lantern-review"]);
  });

  test("only this project's Tasks are listed, and a Task of another project or none is never acted on", async () => {
    const { tasks } = (await (await fetch(`${base}/api/fleet`)).json()) as { tasks: { name: string }[] };
    assert.deepEqual(
      tasks.map((t) => t.name),
      ["lantern-review"],
    );
    const before = actions(root).length;
    for (const task of ["stranger-task", "neighbour-task"]) {
      for (const [action, body] of [
        ["send", { task, text: "hi" }],
        ["pause", { task }],
        ["wake", { task }],
      ] as const)
        assert.equal((await post(action, body)).status, 404, `${action} ${task}`);
      const terminal = await fetch(`${base}/api/fleet/terminal?task=${task}&cols=80&rows=24`, {
        headers: { "x-assetgen-fleet": "1", "x-assetgen-secret": SECRET },
      });
      assert.equal(terminal.status, 404, `terminal ${task}`);
    }
    assert.equal(actions(root).length, before, "Fleet was never asked to act");
  });

  test("a bad Task name or Question id is refused before Fleet is called", async () => {
    const before = actions(root).length;
    assert.equal((await post("pause", { task: "--all" })).status, 400);
    assert.equal((await post("send", { task: "lantern-review", text: "x", answers: "-x" })).status, 400);
    assert.equal((await post("send", { task: "lantern-review", text: "" })).status, 400);
    assert.equal(actions(root).length, before);
  });

  test("templates show each Task's harness, model and limits before anything starts", async () => {
    const res = await fetch(`${base}/api/fleet/templates`, {
      headers: { "x-assetgen-secret": SECRET, "x-assetgen-fleet": "1" },
    });
    assert.equal(res.status, 200);
    const { templates } = (await res.json()) as { templates: unknown[] };
    assert.deepEqual(templates, [
      {
        name: "review step",
        budget: "about one review session",
        variables: ["asset"],
        tasks: [
          {
            name: "review-{{asset}}",
            harness: "claude",
            model: "example-model",
            host: "",
            pauseAfterMs: 600000,
            configRef: "",
          },
        ],
      },
    ]);
  });

  test("a start applies the Tasks undispatched, then dispatch applies them again dispatched", async () => {
    const started = await post("start", { template: "review step", variables: { asset: "lantern" } });
    assert.equal(started.status, 200);
    const { id, tasks } = (await started.json()) as { id: string; tasks: { name: string; model: string }[] };
    assert.deepEqual(
      tasks.map((t) => [t.name, t.model]),
      [["review-lantern", "example-model"]],
    );
    const applied = () =>
      readFileSync(join(root, "applied"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              items: {
                metadata: { name: string; labels?: Record<string, string> };
                spec: { dispatch: boolean; brief: string };
              }[];
            },
        );
    const first = applied().at(-1)?.items[0];
    assert.equal(first?.metadata.name, "review-lantern");
    assert.equal(first?.metadata.labels?.["assetgen.dev/project"], "default", "a started Task carries its project");
    assert.equal(first?.spec.brief, "Review lantern.");
    assert.equal(first?.spec.dispatch, false);
    assert.equal((await post("dispatch", { id })).status, 200);
    assert.equal(applied().at(-1)?.items[0].spec.dispatch, true);
    assert.equal((await post("dispatch", { id })).status, 404, "a start is dispatched once");
  });

  test("a start belongs to its project and is dispatched or cancelled once", async () => {
    const { id } = (await (await post("start", { template: "review step", variables: { asset: "hall" } })).json()) as {
      id: string;
    };
    const [dispatched, cancelled] = await Promise.all([post("dispatch", { id }), post("cancel", { id })]);
    assert.deepEqual([dispatched.status, cancelled.status].sort(), [200, 404]);
  });

  test("cancelling a start deletes the undispatched Tasks", async () => {
    const { id } = (await (await post("start", { template: "review step", variables: { asset: "well" } })).json()) as {
      id: string;
    };
    assert.equal((await post("cancel", { id })).status, 200);
    assert.deepEqual(actions(root).at(-1), ["delete", "task", "review-well"]);
  });

  test("a start never reuses the name of a Task that already exists", async () => {
    const res = await post("start", { template: "review step", variables: { asset: "taken" } });
    assert.equal(res.status, 409);
    assert.deepEqual(actions(root).at(-1), ["apply", "--create-only", "-f", "-"]);
  });

  test("a dispatch that fails can be tried again or cancelled", async () => {
    const { id } = (await (
      await post("start", { template: "review step", variables: { asset: "broken" } })
    ).json()) as {
      id: string;
    };
    assert.equal((await post("dispatch", { id })).status, 502);
    assert.equal((await post("dispatch", { id })).status, 502, "still waiting after a failure");
    assert.equal((await post("cancel", { id })).status, 200);
    assert.deepEqual(actions(root).at(-1), ["delete", "task", "review-broken"]);
  });

  test("a variable that would break the Task name is refused", async () => {
    const res = await post("start", { template: "review step", variables: { asset: "Bad Name" } });
    assert.equal(res.status, 400);
  });

  test("every action is written to the audit file, without message text", async () => {
    const lines = readFileSync(join(root, "audit.jsonl"), "utf8").trim().split("\n");
    const entries = lines.map(
      (line) => JSON.parse(line) as { who: string; action: string; argv: string[]; code: number },
    );
    assert.ok(entries.some((e) => e.who === LOGIN && e.action === "pause"));
    const send = entries.find((e) => e.action === "send");
    assert.ok(send);
    assert.ok(!JSON.stringify(entries).includes("Yes, keep it."));
  });

  test("the terminal relays the session read-only: only a resize and a detach are ever written to the stream", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review&cols=100&rows=30`, {
      headers: { "x-assetgen-secret": SECRET, "x-assetgen-fleet": "1" },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes("event: output")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += Buffer.from(value).toString("utf8");
    }
    assert.match(text, /event: snapshot\ndata: \{"cols":80/);
    const output = /event: output\ndata: (\S+)/.exec(text)?.[1] ?? "";
    assert.equal(Buffer.from(output, "base64").toString("utf8"), "thinking about lanterns\r\n");
    controller.abort();
    const stdin = join(root, "stdin.bin");
    for (let i = 0; i < 50 && readFileSync(stdin).length < 30; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(
      readFileSync(stdin),
      Buffer.concat([frame(0x83, JSON.stringify({ rows: 30, cols: 100 })), frame(0x84, "")]),
    );
    assert.deepEqual(actions(root).at(-1), ["attach", "--json", "lantern-review"]);
  });

  test("the page serves the terminal emulator it loads", async () => {
    for (const file of ["/xterm.mjs", "/xterm.css", "/fleet-control.js"])
      assert.equal((await fetch(base + file)).status, 200, file);
  });

  test("a Fleet request without the page's own header is refused, so another site cannot make one", async () => {
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, {
      headers: { "x-assetgen-secret": SECRET },
    });
    assert.equal(res.status, 403);
  });

  test("the terminal needs the same identity as an action", async () => {
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, { headers: { "x-assetgen-fleet": "1" } });
    assert.equal(res.status, 401);
  });
});

describe("Fleet actions are throttled", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetgen-orchestrate-throttle-"));
    const store = join(root, "store");
    mkdirSync(store);
    writeFileSync(join(root, "secret"), SECRET);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      fleet: {
        command: [fakeFleet(root)],
        orchestration: true,
        access: { secret_file: join(root, "secret") },
        actions_per_minute: 1,
      },
    });
    ({ base, server } = await startDashboard(config, store));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("past the limit an action answers 429 and Fleet is not called", async () => {
    const pause = () =>
      fetch(`${base}/api/fleet/pause`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-assetgen-fleet": "1", "x-assetgen-secret": SECRET },
        body: JSON.stringify({ task: "lantern-review" }),
      });
    assert.equal((await pause()).status, 200);
    assert.equal((await pause()).status, 429);
    assert.equal(actions(root).length, 1);
  });
});
