import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { until } from "./support.ts";

const STRAY_WORKER = join(import.meta.dirname, "stray-worker.ts");

const alive = (pid: number) => {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

async function workerLeftBy(ending: "failure" | "argument" | "SIGTERM" | "SIGINT" | "SIGHUP"): Promise<number> {
  const script = spawn(process.execPath, [STRAY_WORKER, ending], { stdio: ["ignore", "pipe", "ignore"] });
  let printed = "";
  script.stdout.on("data", (chunk) => (printed += chunk));
  const exited = new Promise((resolve) => script.on("exit", resolve));
  await until(() => printed.includes("\n"), "the worker's pid");
  const pid = Number(printed.trim());
  if (ending !== "failure" && ending !== "argument") {
    assert.ok(alive(pid), `the worker ${pid} runs`);
    script.kill(ending);
  }
  await exited;
  return pid;
}

for (const ending of ["failure", "argument", "SIGTERM", "SIGINT", "SIGHUP"] as const)
  test(`a worker started by a test is stopped when the test process ends by ${ending}`, async () => {
    const pid = await workerLeftBy(ending);
    await until(() => !alive(pid), `the worker ${pid} to stop`).catch(() => {
      process.kill(pid, "SIGKILL");
      assert.fail(`the worker ${pid} outlived the test process that started it`);
    });
  });
