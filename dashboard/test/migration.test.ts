import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

test("the dashboard server copies an old config folder to the new name on start and keeps the old one", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "assetsmith-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store");
  mkdirSync(store);
  const config = join(root, ".config");
  mkdirSync(join(config, "assetgen"), { recursive: true });
  writeFileSync(join(config, "assetgen", "extra.txt"), "kept");
  const port = await freePort();
  const server = spawn(process.execPath, [SERVER, "--store", store, "--port", String(port)], {
    stdio: "ignore",
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, "state") },
  });
  t.after(() => server.kill());
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/summary`);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.equal(readFileSync(join(config, "assetsmith", "extra.txt"), "utf8"), "kept");
  assert.ok(existsSync(join(config, "assetsmith", ".migrated-from-assetgen")));
  assert.ok(existsSync(join(config, "assetgen", "extra.txt")));
});
