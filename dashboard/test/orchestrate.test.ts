import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { IncomingMessage } from "node:http";
import { caller, identityOf } from "../src/orchestrate.ts";
import { startDashboard } from "./dashboard-server.ts";
import { fakeStream, frame, parseFrames, stalledStream } from "./fleet-stream.ts";

const SECRET = "s3cret-for-tests";
const LOGIN = "someone@example.test";

const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

function fakeFleet(root: string): string {
  writeJson(join(root, "tasks.json"), [
    {
      metadata: { name: "lantern-review", labels: { "thurcast.dev/project": "default" } },
      status: { phase: "Running", declared: [{ kind: "Question", id: "gate-glow-g1", text: "Keep the glow?" }] },
    },
    { metadata: { name: "stranger-task" }, status: { phase: "Running" } },
    {
      metadata: { name: "neighbour-task", labels: { "thurcast.dev/project": "elsewhere" } },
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

async function startServer(
  config: string,
  store: string,
  env: Record<string, string> = {},
): Promise<{ base: string; server: ChildProcess }> {
  return startDashboard(["--config", config, "--store", store], { env: { ...process.env, ...env } });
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
    terminalInput: false,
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
        headers: { "x-thurcast-secret": secret },
        socket: { remoteAddress: "127.0.0.1" },
      }) as unknown as IncomingMessage;
    const app = { ...control, appToken: "launch-token-for-tests" };
    assert.equal(caller(withToken("launch-token-for-tests"), app), "app");
    assert.equal(caller(withToken("another-token"), app), undefined);
    assert.equal(caller(withToken("launch-token-for-tests"), control), undefined);
    assert.equal(identityOf(app), "app-or-tailnet");
  });

  test("the secret header of the previous release is still accepted", () => {
    const old = {
      headers: { "x-assetsmith-secret": "launch-token-for-tests" },
      socket: { remoteAddress: "127.0.0.1" },
    };
    assert.equal(caller(old as unknown as IncomingMessage, { ...control, appToken: "launch-token-for-tests" }), "app");
  });
});

describe("Fleet orchestration, off by default", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-orchestrate-off-"));
    const store = join(root, "store");
    mkdirSync(store);
    const config = join(root, "dashboard.json");
    writeJson(config, { title: "Fixture", fleet: { command: [fakeFleet(root)] } });
    ({ base, server } = await startServer(config, store));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("with orchestration and the terminal view unset, every action and the terminal answer 404 and Fleet is never called", async () => {
    const summary = (await (await fetch(`${base}/api/summary`)).json()) as { fleetControl: unknown };
    assert.deepEqual(summary.fleetControl, { orchestration: false, terminal: false, typing: false, identity: "none" });
    for (const path of ["send", "pause", "wake", "start", "dispatch", "cancel"]) {
      const res = await fetch(`${base}/api/fleet/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-thurcast-secret": SECRET },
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

  const post = (path: string, body: unknown, headers: Record<string, string> = { "x-thurcast-secret": SECRET }) =>
    fetch(`${base}/api/fleet/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-fleet": "1", ...headers },
      body: JSON.stringify(body),
    });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-orchestrate-on-"));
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
          metadata: {
            name: "review-{{asset}}",
            labels: { "thurcast.dev/role": "reviewer", "thurcast.dev/asset": "{{asset}}", plain: "kept" },
          },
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
    ({ base, server } = await startServer(config, store));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the summary says what is switched on and how a caller proves who they are", async () => {
    const summary = (await (await fetch(`${base}/api/summary`)).json()) as { fleetControl: unknown };
    assert.deepEqual(summary.fleetControl, {
      orchestration: true,
      terminal: true,
      typing: false,
      identity: "tailnet-or-secret",
    });
  });

  test("an action without the secret or an allowed tailnet login is refused and runs nothing", async () => {
    const before = actions(root).length;
    assert.equal((await post("pause", { task: "lantern-review" }, {})).status, 401);
    assert.equal((await post("pause", { task: "lantern-review" }, { "x-thurcast-secret": "wrong" })).status, 401);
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
      { "x-thurcast-secret": SECRET, origin: "https://evil.test" },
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

  test("this project's Tasks are listed, a Task with no project label is listed apart and only watched, and a Task of another project is never touched", async () => {
    const { tasks, others } = (await (await fetch(`${base}/api/fleet`)).json()) as {
      tasks: { name: string }[];
      others: { name: string }[];
    };
    assert.deepEqual(
      tasks.map((t) => t.name),
      ["lantern-review"],
    );
    assert.deepEqual(
      others.map((t) => t.name),
      ["stranger-task"],
    );
    const before = actions(root).length;
    for (const task of ["stranger-task", "neighbour-task"]) {
      for (const [action, body] of [
        ["send", { task, text: "hi" }],
        ["pause", { task }],
        ["wake", { task }],
      ] as const)
        assert.equal((await post(action, body)).status, 404, `${action} ${task}`);
    }
    const controller = new AbortController();
    const watched = await fetch(`${base}/api/fleet/terminal?task=stranger-task`, {
      headers: { "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET },
      signal: controller.signal,
    });
    const reader = (watched.body as ReadableStream<Uint8Array>).getReader();
    const ready = Buffer.from((await reader.read()).value ?? []).toString("utf8");
    controller.abort();
    const detached = frame(0x84, "");
    const recordedStdin = () =>
      existsSync(join(root, "stdin.bin")) ? readFileSync(join(root, "stdin.bin")) : Buffer.alloc(0);
    for (let i = 0; i < 100 && !recordedStdin().includes(detached); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(recordedStdin().includes(detached), "the watched stream detached");
    rmSync(join(root, "stdin.bin"));
    assert.match(ready, /^event: ready\ndata: \{"id":"[0-9a-f]{32}","typing":false,"app":false\}/);
    const neighbour = await fetch(`${base}/api/fleet/terminal?task=neighbour-task`, {
      headers: { "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET },
    });
    assert.equal(neighbour.status, 404, "terminal neighbour-task");
    assert.deepEqual(
      actions(root)
        .slice(before)
        .map((argv) => argv.join(" ")),
      ["attach --json stranger-task"],
      "Fleet was only asked to open the watched stream",
    );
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
      headers: { "x-thurcast-secret": SECRET, "x-thurcast-fleet": "1" },
    });
    assert.equal(res.status, 200);
    const { templates } = (await res.json()) as { templates: { name: string; builtIn: boolean }[] };
    assert.deepEqual(
      templates.filter((t) => t.builtIn).map((t) => t.name),
      ["asset-generator", "stage-fixer", "qa-reviewer"],
    );
    assert.deepEqual(
      templates.filter((t) => !t.builtIn),
      [
        {
          name: "review step",
          builtIn: false,
          label: "review step",
          note: "",
          context: [],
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
      ],
    );
  });

  test("with no fleet.spawn.workspace, a built-in template says what to set and is refused before Fleet", async () => {
    const res = await fetch(`${base}/api/fleet/templates`, {
      headers: { "x-thurcast-secret": SECRET, "x-thurcast-fleet": "1" },
    });
    const { templates } = (await res.json()) as { templates: { name: string; needs?: string }[] };
    assert.equal(templates.find((t) => t.name === "asset-generator")?.needs, "fleet.spawn.workspace");
    assert.equal(templates.find((t) => t.name === "review step")?.needs, undefined);
    const before = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "";
    const started = await post("start", {
      template: "asset-generator",
      variables: { name: "lamp-maker", stage: "batch-a", assets: "lamp" },
    });
    assert.equal(started.status, 400);
    assert.match(((await started.json()) as { error: string }).error, /fleet\.spawn\.workspace/);
    const after = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "";
    assert.equal(after.includes("lamp-maker"), before.includes("lamp-maker"));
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
    assert.equal(first?.metadata.labels?.["thurcast.dev/project"], "default", "a started Task carries its project");
    assert.equal(first?.metadata.labels?.["thurcast.dev/role"], "reviewer");
    assert.deepEqual(
      Object.keys(first?.metadata.labels ?? {}).filter((key) => key.startsWith("assetsmith.")),
      [],
      "no label is written under the previous name",
    );
    assert.equal(first?.metadata.labels?.plain, "kept");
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
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, {
      headers: { "x-thurcast-secret": SECRET, "x-thurcast-fleet": "1" },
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
      Buffer.concat([frame(0x83, JSON.stringify({ rows: 0, cols: 0 })), frame(0x84, "")]),
    );
    assert.deepEqual(actions(root).at(-1), ["attach", "--json", "lantern-review"]);
  });

  test("the page serves the terminal emulator it loads", async () => {
    for (const file of [
      "/xterm.mjs",
      "/xterm.css",
      "/xterm-addon-fit.mjs",
      "/xterm-addon-webgl.mjs",
      "/fleet-control.js",
    ])
      assert.equal((await fetch(base + file)).status, 200, file);
  });

  test("a Fleet request without the page's own header is refused, so another site cannot make one", async () => {
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, {
      headers: { "x-thurcast-secret": SECRET },
    });
    assert.equal(res.status, 403);
  });

  test("the page header of the previous release still passes the page check", async () => {
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, {
      headers: { "x-assetsmith-fleet": "1" },
    });
    assert.equal(res.status, 401);
  });

  test("the terminal needs the same identity as an action", async () => {
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, {
      headers: { "x-thurcast-fleet": "1" },
    });
    assert.equal(res.status, 401);
  });
});

describe("Fleet actions are throttled", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-orchestrate-throttle-"));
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
    ({ base, server } = await startServer(config, store));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("past the limit an action answers 429 and Fleet is not called", async () => {
    const pause = () =>
      fetch(`${base}/api/fleet/pause`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET },
        body: JSON.stringify({ task: "lantern-review" }),
      });
    assert.equal((await pause()).status, 200);
    assert.equal((await pause()).status, 429);
    assert.equal(actions(root).length, 1);
  });
});

const APP_TOKEN = "launch-token-for-tests";

describe("typing into a terminal", () => {
  const sessions: { root: string; base: string; server: ChildProcess }[] = [];

  const setup = async (fleet: Record<string, unknown>) => {
    const root = mkdtempSync(join(tmpdir(), "thurcast-typing-"));
    const store = join(root, "store");
    mkdirSync(store);
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      fleet: {
        command: [fakeFleet(root)],
        terminal_view: true,
        access: { secret_file: join(root, "secret") },
        ...fleet,
      },
    });
    const started = await startServer(config, store, { THURCAST_APP_TOKEN: APP_TOKEN });
    const session = { root, ...started };
    sessions.push(session);
    return session;
  };

  after(async () => {
    for (const { server, root } of sessions) {
      const exited = server.exitCode === null && server.signalCode === null ? once(server, "exit") : undefined;
      server.kill();
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  });

  const headers = (secret: string) => ({
    "content-type": "application/json",
    "x-thurcast-fleet": "1",
    "x-thurcast-secret": secret,
  });

  const open = async (base: string, secret: string) => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/fleet/terminal?task=lantern-review`, {
      headers: headers(secret),
      signal: controller.signal,
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let text = "";
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString("utf8");
      }
      return text;
    };
    const first = await until("\n\n");
    const ready = JSON.parse(/^event: ready\ndata: (.*)$/m.exec(first)?.[1] ?? "null") as {
      id: string;
      typing: boolean;
    };
    return { ready, first, until, close: () => controller.abort() };
  };

  const send = (base: string, secret: string, body: unknown) =>
    fetch(`${base}/api/fleet/terminal/input`, { method: "POST", headers: headers(secret), body: JSON.stringify(body) });

  const recorded = async (root: string, bytes: number) => {
    const stdin = join(root, "stdin.bin");
    for (let i = 0; i < 100 && !(existsSync(stdin) && readFileSync(stdin).length >= bytes); i++)
      await new Promise((r) => setTimeout(r, 50));
    return readFileSync(stdin);
  };

  test("the summary says who may type: the app only, everyone allowed, or nobody", async () => {
    const typing = async (base: string) =>
      ((await (await fetch(`${base}/api/summary`)).json()) as { fleetControl: { typing: unknown } }).fleetControl
        .typing;
    assert.equal(await typing((await setup({})).base), "app");
    assert.equal(await typing((await setup({ terminal_input: true })).base), "config");
  });

  test("the viewer gets an unguessable id first, and the app may type", async () => {
    const { root, base } = await setup({});
    const terminal = await open(base, APP_TOKEN);
    assert.ok(terminal.first.startsWith("event: ready\n"));
    assert.match(terminal.ready.id, /^[0-9a-f]{32}$/);
    assert.equal(terminal.ready.typing, true);
    const resize = frame(0x83, JSON.stringify({ rows: 0, cols: 0 }));
    const input = frame(0x81, "hello\r");
    assert.equal((await send(base, APP_TOKEN, { id: terminal.ready.id, input: "hello\r" })).status, 200);
    assert.deepEqual(await recorded(root, resize.length + input.length), Buffer.concat([resize, input]));
    const echoed = await terminal.until("event: output\ndata: aGVsbG8N");
    assert.ok(echoed.includes(Buffer.from("hello\r").toString("base64")));
    terminal.close();
  });

  test("a paste goes as a paste frame and a resize as a resize frame", async () => {
    const { root, base } = await setup({});
    const terminal = await open(base, APP_TOKEN);
    const id = terminal.ready.id;
    assert.equal((await send(base, APP_TOKEN, { id, paste: "multi\nline" })).status, 200);
    assert.equal((await send(base, APP_TOKEN, { id, resize: { rows: 20, cols: 90 } })).status, 200);
    const expected = Buffer.concat([
      frame(0x83, JSON.stringify({ rows: 0, cols: 0 })),
      frame(0x82, "multi\nline"),
      frame(0x83, JSON.stringify({ rows: 20, cols: 90 })),
    ]);
    assert.deepEqual(await recorded(root, expected.length), expected);
    terminal.close();
  });

  test("a caller who is not the app is read-only unless terminal_input is set, and may not resize the session", async () => {
    const { root, base } = await setup({});
    const terminal = await open(base, SECRET);
    assert.equal(terminal.ready.typing, false);
    const id = terminal.ready.id;
    assert.equal((await send(base, SECRET, { id, input: "rm -rf" })).status, 403);
    assert.equal((await send(base, SECRET, { id, paste: "rm -rf" })).status, 403);
    assert.equal((await send(base, SECRET, { id, resize: { rows: 25, cols: 99 } })).status, 403);
    const opening = frame(0x83, JSON.stringify({ rows: 0, cols: 0 }));
    assert.deepEqual(await recorded(root, opening.length), opening);
    terminal.close();
  });

  test("a Task with no project label takes keys and a size like any agent, once terminal_input lets the caller type", async () => {
    const { root, base } = await setup({ terminal_input: true });
    for (const secret of [SECRET, APP_TOKEN]) {
      const controller = new AbortController();
      const res = await fetch(`${base}/api/fleet/terminal?task=stranger-task`, {
        headers: headers(secret),
        signal: controller.signal,
      });
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const ready = Buffer.from((await reader.read()).value ?? []).toString("utf8");
      const id = /"id":"([0-9a-f]{32})"/.exec(ready)?.[1];
      assert.match(ready, /"typing":true/);
      assert.equal((await send(base, secret, { id, input: "ls\r" })).status, 200);
      assert.equal((await send(base, secret, { id, resize: { rows: 20, cols: 90 } })).status, 200);
      controller.abort();
    }
    const framesOf = (type: number) =>
      existsSync(join(root, "stdin.bin"))
        ? parseFrames(readFileSync(join(root, "stdin.bin"))).filter((f) => f.type === type)
        : [];
    for (let i = 0; i < 200 && (framesOf(0x81).length < 2 || framesOf(0x83).length < 4); i++)
      await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(
      framesOf(0x81).map((f) => f.payload),
      ["ls\r", "ls\r"],
    );
    assert.deepEqual(
      framesOf(0x83)
        .map((f) => f.payload)
        .sort(),
      [
        JSON.stringify({ rows: 0, cols: 0 }),
        JSON.stringify({ rows: 0, cols: 0 }),
        JSON.stringify({ rows: 20, cols: 90 }),
        JSON.stringify({ rows: 20, cols: 90 }),
      ].sort(),
    );
  });

  test("with terminal_input set, any allowed caller may type", async () => {
    const { root, base } = await setup({ terminal_input: true });
    const terminal = await open(base, SECRET);
    assert.equal(terminal.ready.typing, true);
    const withoutTheSecret = await fetch(`${base}/api/fleet/terminal/input`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-fleet": "1" },
      body: JSON.stringify({ id: terminal.ready.id, input: "rm -rf\r" }),
    });
    assert.equal(withoutTheSecret.status, 401);
    assert.equal((await send(base, SECRET, { id: terminal.ready.id, input: "ls\r" })).status, 200);
    const sent = Buffer.concat([frame(0x83, JSON.stringify({ rows: 0, cols: 0 })), frame(0x81, "ls\r")]);
    assert.deepEqual(await recorded(root, sent.length), sent);
    terminal.close();
  });

  test("an unknown id is 404, bad sizes and bodies are refused, and the same identity checks apply", async () => {
    const { base } = await setup({});
    const terminal = await open(base, APP_TOKEN);
    const id = terminal.ready.id;
    assert.equal((await send(base, APP_TOKEN, { id: "0".repeat(32), input: "x" })).status, 404);
    assert.equal((await send(base, APP_TOKEN, { id, resize: { rows: 9, cols: 80 } })).status, 400);
    assert.equal((await send(base, APP_TOKEN, { id, resize: { rows: 24, cols: 501 } })).status, 400);
    assert.equal((await send(base, APP_TOKEN, { id, input: "x".repeat((1 << 20) + 1) })).status, 413);
    assert.equal((await send(base, APP_TOKEN, { id })).status, 400);
    assert.equal((await send(base, "wrong", { id, input: "x" })).status, 401);
    const noHeader = await fetch(`${base}/api/fleet/terminal/input`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-secret": APP_TOKEN },
      body: JSON.stringify({ id, input: "x" }),
    });
    assert.equal(noHeader.status, 403);
    terminal.close();
  });

  test("an id works only for the identity that opened it", async () => {
    const { base } = await setup({ terminal_input: true });
    const terminal = await open(base, APP_TOKEN);
    const id = terminal.ready.id;
    assert.equal((await send(base, SECRET, { id, resize: { rows: 20, cols: 90 } })).status, 403);
    assert.equal((await send(base, SECRET, { id, input: "x" })).status, 403);
    assert.equal((await send(base, APP_TOKEN, { id, input: "x" })).status, 200);
    terminal.close();
  });

  test("a session that stops reading gets 429 until it drains", async () => {
    const { root, base } = await setup({});
    const go = join(root, "go");
    writeJson(join(root, "attach.json"), { stream: { argv: [process.execPath, stalledStream(root), go] } });
    const terminal = await open(base, APP_TOKEN);
    const id = terminal.ready.id;
    const chunk = "x".repeat(256 * 1024);
    const statuses: number[] = [];
    for (let i = 0; i < 40 && !statuses.includes(429); i++)
      statuses.push((await send(base, APP_TOKEN, { id, input: chunk })).status);
    assert.equal(statuses.at(-1), 429, JSON.stringify(statuses));
    assert.ok(statuses.slice(0, -1).every((status) => status === 200));
    writeFileSync(go, "");
    let status = 429;
    for (let i = 0; i < 100 && status === 429; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await send(base, APP_TOKEN, { id, input: "y" })).status;
    }
    assert.equal(status, 200);
    terminal.close();
  });

  test("once the viewer leaves, its id is gone", async () => {
    const { base } = await setup({});
    const terminal = await open(base, APP_TOKEN);
    terminal.close();
    let status = 200;
    for (let i = 0; i < 50 && status !== 404; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await send(base, APP_TOKEN, { id: terminal.ready.id, input: "x" })).status;
    }
    assert.equal(status, 404);
  });
});
