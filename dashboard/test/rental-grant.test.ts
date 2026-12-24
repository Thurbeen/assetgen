import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { grantState, giveGrant } from "../../core/src/rental/allowance.ts";
import { readSettings } from "../../core/src/rental/settings.ts";
import { enabled, rentalWorld, rentedBatch, startProvider, writeSettings } from "../../core/test/rental/support.ts";
import { addBatch, tempDir, type World } from "../../core/test/runner/support.ts";
import type { Status } from "../src/status.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");

type Side = { world: World; config: string };
type Done = { code: number | null; stdout: string; stderr: string };

function project(): Side {
  const world = rentalWorld();
  const config = join(tempDir("grant-config"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
  return { world, config };
}

const envOf = (at: Side, more: NodeJS.ProcessEnv = {}) => {
  const { FLEET_TASK: _, ...clean } = at.world.env;
  return { ...clean, ...more };
};

function withoutATerminal(at: Side, ...args: string[]): Done {
  const done = spawnSync(process.execPath, [CLI, ...args, "--config", at.config], {
    env: envOf(at),
    encoding: "utf8",
    input: "5\n",
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

const SCRIPT = (process.env.PATH ?? "")
  .split(delimiter)
  .map((folder) => join(folder, "script"))
  .find((path) => existsSync(path));

const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

function typedInATerminal(at: Side, typed: string, args: string[], more: NodeJS.ProcessEnv = {}): Done {
  const command = [process.execPath, CLI, ...args, "--config", at.config].map(quoted).join(" ");
  assert.ok(SCRIPT, "these tests need script, of util-linux, for a terminal");
  const done = spawnSync(SCRIPT, ["-qec", command, "/dev/null"], {
    env: envOf(at, more),
    encoding: "utf8",
    input: `${typed}\n`,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

function statusOf(at: Side): Status {
  const done = spawnSync(process.execPath, [CLI, "status", "--json", "--config", at.config], {
    env: envOf(at),
    encoding: "utf8",
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout);
}

const CEILING_OF_20 = { enabled: true, ceiling: 20 };

describe("the commands only a person types", () => {
  test("none of them works without a terminal, and each says who types it", () => {
    const at = project();
    writeSettings(at.world, CEILING_OF_20);
    for (const args of [
      ["rental", "grant", "5", "--hours", "8"],
      ["rental", "revoke"],
      ["rental", "on"],
      ["rental", "ceiling", "50"],
      ["rental", "agent-cap", "2"],
    ]) {
      const done = withoutATerminal(at, ...args);
      assert.equal(done.code, 1, `${args.join(" ")}\n${done.stdout}${done.stderr}`);
      assert.match(done.stderr, /only a person types this, in a terminal of their own/, args.join(" "));
    }
    assert.equal(grantState(at.world.store), undefined);
    assert.deepEqual(readSettings(at.world.store).rentals, CEILING_OF_20);
  });

  test("a person grants a budget by typing the amount again, and status shows it", () => {
    const at = project();
    writeSettings(at.world, CEILING_OF_20);
    const done = typedInATerminal(at, "5", ["rental", "grant", "5", "--hours", "8"]);
    assert.equal(done.code, 0, done.stdout);
    assert.match(done.stdout, /agents may rent for up to \$5\.00 until /);
    const grant = statusOf(at).spend.grant;
    assert.deepEqual([grant?.standing, grant?.amount, grant?.left, grant?.spent], ["active", 5, 5, 0]);
    const lines = spawnSync(process.execPath, [CLI, "status", "--text", "--config", at.config], {
      env: envOf(at),
      encoding: "utf8",
    }).stdout;
    assert.match(lines, /budget\s+\$5\.00 left of \$5\.00 granted until .*; revoke it with: thurcast rental revoke/);
  });

  test("a wrong confirmation, a Fleet Task, a session name and an amount over the ceiling grant nothing", () => {
    const at = project();
    writeSettings(at.world, CEILING_OF_20);
    const grant = ["rental", "grant", "5", "--hours", "8"];
    assert.equal(typedInATerminal(at, "yes", grant).code, 1);
    assert.equal(typedInATerminal(at, "5", grant, { FLEET_TASK: "lantern-builder" }).code, 1);
    assert.equal(typedInATerminal(at, "5", [...grant, "--session", "evening chat"]).code, 1);
    const over = typedInATerminal(at, "50", ["rental", "grant", "50", "--hours", "8"]);
    assert.equal(over.code, 1);
    assert.match(over.stdout, /above the \$20\.0000 left of the store ceiling/);
    assert.equal(typedInATerminal(at, "5", ["rental", "grant", "5"]).code, 2, "a grant needs --hours");
    assert.equal(grantState(at.world.store), undefined);
  });

  test("a person revokes the budget, switches rentals on, and sets the ceiling and the agent cap", () => {
    const at = project();
    writeSettings(at.world, { enabled: false, ceiling: 20 });
    assert.equal(typedInATerminal(at, "5", ["rental", "grant", "5", "--hours", "8"]).code, 0);
    assert.equal(typedInATerminal(at, "revoke", ["rental", "revoke"]).code, 0);
    assert.equal(statusOf(at).spend.grant?.standing, "revoked");

    assert.equal(typedInATerminal(at, "on", ["rental", "on"]).code, 0);
    assert.equal(typedInATerminal(at, "50", ["rental", "ceiling", "50"]).code, 0);
    assert.equal(typedInATerminal(at, "2", ["rental", "agent-cap", "2"]).code, 0);
    const { rentals } = readSettings(at.world.store);
    assert.deepEqual([rentals?.enabled, rentals?.ceiling, rentals?.agentCap], [true, 50, 2]);
    assert.equal(typedInATerminal(at, "nope", ["rental", "agent-cap", "9"]).code, 1);
    assert.equal(readSettings(at.world.store).rentals?.agentCap, 2);
  });
});

describe("an agent rents inside a budget and not outside it", () => {
  test("a run an agent starts rents under the grant, the use is counted, and after a revoke nothing is asked of the provider", async (t) => {
    const at = project();
    const provider = await startProvider(t);
    writeSettings(at.world, enabled(provider, { agentCap: 0 }));
    const run = (batch: string) =>
      spawnSync(process.execPath, [CLI, "batch", "run", batch, "--json", "--config", at.config], {
        env: envOf(at),
        encoding: "utf8",
        timeout: 300_000,
      });

    addBatch(at.world, rentedBatch("b1", ["anvil"]));
    const first = run("b1");
    assert.equal(first.status, 1, `no budget: the agent's run is refused\n${first.error}\n${first.stderr}`);
    assert.equal((await provider.state()).created.length, 0);

    giveGrant(at.world.store, { amount: 5, hours: 8, by: "robin", ceilingLeft: 20 });
    assert.equal(run("b1").status, 0);
    assert.equal((await provider.state()).created.length, 1);
    const used = statusOf(at).spend.grant;
    assert.equal(used?.uses.length, 1);
    assert.deepEqual([used?.uses[0]?.batch, used?.uses[0]?.started_by], ["b1", "an agent on the command line"]);
    assert.ok((used?.spent ?? 0) > 0 && (used?.left ?? 5) < 5);

    assert.equal(typedInATerminal(at, "revoke", ["rental", "revoke"]).code, 0);
    addBatch(at.world, rentedBatch("b2", ["crate"]));
    const refused = run("b2");
    assert.equal(refused.status, 1);
    assert.match(`${refused.stdout}${refused.stderr}`, /may not rent this.*the budget was revoked/s);
    assert.equal((await provider.state()).created.length, 1);
  });
});
