import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "target", "debug", "assetsmith-app");
const DISPLAY_NUMBER = 97;

const root = mkdtempSync(join(tmpdir(), "assetsmith-app-"));
const started: ChildProcess[] = [];

function launch(command: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  started.push(child);
  return child;
}

function lineMatching(child: ChildProcess, pattern: RegExp, timeoutMs: number): Promise<RegExpMatchArray> {
  return new Promise((resolve, reject) => {
    let seen = "";
    const timer = setTimeout(() => reject(new Error(`no line matching ${pattern} in:\n${seen}`)), timeoutMs);
    const read = (chunk: Buffer) => {
      seen += chunk.toString();
      const match = seen.match(pattern);
      if (match) {
        clearTimeout(timer);
        resolve(match);
      }
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
  });
}

const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => resolve(socket.destroy() === socket));
    socket.once("error", () => resolve(false));
  });

async function until(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

let env: NodeJS.ProcessEnv;

before(async () => {
  const store = join(root, "store");
  mkdirSync(join(store, "_pipeline"), { recursive: true });
  const config = join(root, "dashboard.json");
  writeFileSync(config, JSON.stringify({ title: "Example", store }));
  env = { ...process.env, ASSETSMITH_DASHBOARD_CONFIG: config, XDG_CONFIG_HOME: join(root, "config") };
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    launch("Xvfb", [`:${DISPLAY_NUMBER}`, "-screen", "0", "1280x900x24"], env);
    env.DISPLAY = `:${DISPLAY_NUMBER}`;
    assert.ok(await until(async () => existsSync(`/tmp/.X11-unix/X${DISPLAY_NUMBER}`), 10_000), "Xvfb did not start");
  }
});

after(() => {
  for (const child of started) {
    child.kill("SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  rmSync(root, { recursive: true, force: true });
});

test("the app starts the dashboard server, shows it, and takes the server down when it ends", async () => {
  const app = launch(APP, [], env);
  const [, url, port] = await lineMatching(app, /serving (http:\/\/127\.0\.0\.1:(\d+)\/)/, 30_000);

  const projects = await fetch(new URL("api/projects", url));
  assert.equal(projects.status, 200);
  assert.equal(((await projects.json()) as { projects: unknown[] }).projects.length, 1);

  app.kill("SIGKILL");
  assert.ok(await until(async () => !(await portOpen(Number(port))), 5_000), "the server outlived the app");
});
