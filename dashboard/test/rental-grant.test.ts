import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { grantState, giveGrant } from "../../core/src/rental/allowance.ts";
import { readSettings } from "../../core/src/rental/settings.ts";
import { enabled, rentalWorld, rentedBatch, startProvider, writeSettings } from "../../core/test/rental/support.ts";
import { addBatch, tempDir, type World } from "../../core/test/runner/support.ts";
import { SETTING_CHANGES } from "../src/person-commands.ts";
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
  const redirect = args.includes("<") ? args.slice(args.indexOf("<")) : [];
  const words = args.slice(0, args.length - redirect.length);
  const command = [...[process.execPath, CLI, ...words, "--config", at.config].map(quoted), ...redirect].join(" ");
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

const COMMANDS = [
  ["rental", "grant", "5", "--hours", "8"],
  ["rental", "revoke"],
  ["rental", "on"],
  ["rental", "ceiling", "50"],
  ["rental", "agent-cap", "2"],
];

const CEILING_OF_20 = { enabled: true, ceiling: 20 };

describe("the commands only a person types", () => {
  test("none of them works without a terminal, and each says who types it", () => {
    const at = project();
    writeSettings(at.world, CEILING_OF_20);
    for (const args of COMMANDS) {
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
    const wrongWord = typedInATerminal(at, "yes", grant);
    assert.equal(wrongWord.code, 1);
    assert.match(wrongWord.stdout, /up to \$5\.00 in all, during 8 hours.*not confirmed: 5 was not typed/s);
    for (const args of COMMANDS) {
      const inATask = typedInATerminal(at, args.at(-1) as string, args, { FLEET_TASK: "lantern-builder" });
      assert.equal(inATask.code, 1, args.join(" "));
      assert.match(inATask.stdout, /it runs inside Fleet Task lantern-builder; nothing changed/, args.join(" "));
      const named = typedInATerminal(at, args.at(-1) as string, [...args, "--session", "evening chat"]);
      assert.equal(named.code, 1, args.join(" "));
      assert.match(named.stdout, /it names the session evening chat; nothing changed/, args.join(" "));
    }
    const refusedBeforeItsArguments = typedInATerminal(at, "5", ["rental", "grant", "5"], { FLEET_TASK: "lantern" });
    assert.equal(refusedBeforeItsArguments.code, 1);
    const pipedIn = typedInATerminal(at, "5", [...grant, "<", "/dev/null"]);
    assert.equal(pipedIn.code, 1);
    assert.match(pipedIn.stdout, /its input or output is not a terminal/);

    for (const [args, code, why] of [
      [["rental", "grant", "50", "--hours", "8"], 1, /above the \$20\.00 left of the store ceiling/],
      [["rental", "grant", "5"], 2, /a grant needs an expiry/],
      [["rental", "grant", "5", "--hours", "0"], 2, /--hours is above 0 and at most 168/],
      [["rental", "grant", "5", "--hours", "169"], 2, /--hours is above 0 and at most 168/],
      [["rental", "grant", "0", "--hours", "8"], 2, /the budget is an amount in USD above 0/],
      [["rental", "grant", "1e9", "--hours", "8"], 2, /the budget is an amount in USD above 0/],
      [["rental", "ceiling", "0"], 2, /the ceiling is an amount in USD above 0/],
      [["rental", "ceiling", "9".repeat(400)], 2, /the ceiling is an amount in USD above 0/],
    ] as const) {
      const done = typedInATerminal(at, args[2] ?? "", [...args]);
      assert.equal(done.code, code, `${args.slice(0, 5).join(" ")}\n${done.stdout}`);
      assert.match(done.stdout, why);
      assert.doesNotMatch(done.stdout, /to confirm/, `${args.slice(0, 5).join(" ")} asked before it refused`);
    }
    assert.deepEqual(readSettings(at.world.store).rentals, CEILING_OF_20);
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
    assert.equal(typedInATerminal(at, "0", ["rental", "agent-cap", "0"]).code, 0);
    assert.equal(readSettings(at.world.store).rentals?.agentCap, 0);
    const changes = readFileSync(join(at.world.store, SETTING_CHANGES), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { by: string; setting: string; value: unknown });
    assert.deepEqual(
      changes.map(({ setting, value }) => [setting, value]),
      [
        ["enabled", true],
        ["ceiling", 50],
        ["agentCap", 2],
        ["agentCap", 0],
      ],
    );
    assert.ok(changes.every(({ by }) => by.endsWith(", in a terminal")));

    const noCeiling = project();
    writeSettings(noCeiling.world, { enabled: true });
    const without = typedInATerminal(noCeiling, "5", ["rental", "grant", "5", "--hours", "8"]);
    assert.equal(without.code, 1);
    assert.match(without.stdout, /the store has no ceiling: set one first with thurcast rental ceiling USD/);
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
