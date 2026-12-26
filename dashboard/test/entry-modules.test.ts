import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPOSITORY = new URL("../../", import.meta.url);

const COMMANDS = ["dashboard/src/launch.mjs", "core/src/cli.ts", "core/src/legacy-cli.ts"];

const MODULES_LOADED_FIRST = [
  "dashboard/src/server.ts",
  "dashboard/src/cli.ts",
  "dashboard/src/report-worker.ts",
  "dashboard/src/steps.ts",
  "dashboard/src/small-picture-worker.ts",
  "core/src/runner/queue.ts",
  "core/src/board.ts",
  "core/src/steps.ts",
];

function inAFreshProcess(...args: string[]) {
  const { status, stderr } = spawnSync(process.execPath, args, {
    cwd: fileURLToPath(REPOSITORY),
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status, stderr };
}

for (const command of COMMANDS)
  test(`${command} starts in a process of its own`, () => {
    const { status, stderr } = inAFreshProcess(command, "--help");
    assert.equal(status, 0, stderr);
  });

for (const module of MODULES_LOADED_FIRST)
  test(`${module} loads when nothing else is loaded before it`, () => {
    const load = `await import(${JSON.stringify(new URL(module, REPOSITORY).href)}); process.exit(0);`;
    const { status, stderr } = inAFreshProcess("--input-type=module", "--eval", load);
    assert.equal(status, 0, stderr);
  });
