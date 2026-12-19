import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");

let root: string;
let port: number;
let server: ChildProcess;
let exited: Promise<number | null>;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

const opened = (socket: Socket) => new Promise<void>((resolve) => socket.once("connect", () => resolve()));
const answer = (socket: Socket) =>
  new Promise<string>((resolve) => {
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("close", () => resolve(text));
    socket.on("error", () => resolve(text));
  });

before(async () => {
  root = mkdtempSync(join(tmpdir(), "assetsmith-shutdown-"));
  mkdirSync(join(root, "store"));
  writeFileSync(join(root, "dashboard.json"), JSON.stringify({ title: "Fixture" }));
  port = await freePort();
  server = spawn(process.execPath, [
    SERVER,
    "--config",
    join(root, "dashboard.json"),
    "--store",
    join(root, "store"),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
  ]);
  exited = new Promise((resolve) => server.on("exit", (code) => resolve(code)));
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/summary`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("the dashboard never answered");
});

after(() => {
  server.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

test("on SIGTERM the dashboard stops listening, answers the request in flight, and exits 0", async () => {
  const live = connect(port, "127.0.0.1");
  await opened(live);
  const events = answer(live);
  live.write("GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  const slow = connect(port, "127.0.0.1");
  await opened(slow);
  const reply = answer(slow);
  const body = '{"never": ';
  slow.write(
    `POST /api/decisions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length + 1}\r\nConnection: close\r\n\r\n${body}`,
  );
  await new Promise((r) => setTimeout(r, 200));
  const signalled = Date.now();
  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/summary`), "the listener is closed at once");
  slow.end("}");
  assert.match(await reply, /^HTTP\/1\.1 400 /, "the request in flight got its answer");
  await events;
  assert.equal(await exited, 0);
  assert.ok(Date.now() - signalled < 3000, "it exits once its connections close, not at the fallback");
});
