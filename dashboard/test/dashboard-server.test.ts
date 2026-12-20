import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";

describe("a test dashboard server", () => {
  let squatter: Server;
  let squatterPort: number;
  let home: string;
  const env = () => ({ HOME: home, PATH: process.env.PATH });
  const started: RunningDashboard[] = [];

  before(async () => {
    home = mkdtempSync(join(tmpdir(), "dashboard-server-"));
    squatter = createServer((_req, res) => res.end("someone else"));
    await new Promise<void>((resolve) => squatter.listen(0, "127.0.0.1", resolve));
    squatterPort = (squatter.address() as { port: number }).port;
  });

  after(() => {
    for (const { server } of started) server.kill();
    squatter.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("refuses a port another process holds instead of talking to that process", async () => {
    await assert.rejects(
      startDashboard(["--port", String(squatterPort)], { env: env() }).then((dashboard) => {
        started.push(dashboard);
        return dashboard;
      }),
      /exited/,
    );
  });

  test("gets a server of its own on a port it did not pick", async () => {
    const dashboard = await startDashboard([], { env: env() });
    started.push(dashboard);
    assert.notEqual(dashboard.port, squatterPort);
    const res = await fetch(`${dashboard.base}/`, { redirect: "manual" });
    assert.notEqual(await res.text(), "someone else");
    assert.equal(res.status, 302);
  });
});
