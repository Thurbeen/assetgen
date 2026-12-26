import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { batchesToRun, makeWorld, tempDir, type World } from "../../core/test/runner/support.ts";
import { PROFILE } from "../../core/test-klein/support.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");

export type Side = { world: World; config: string };

export function withItsBatches(store: string, args: string[]): string[] {
  const at = args.findIndex((arg, index) => arg === "batch" && args[index + 1] === "run") + 2;
  const next = args[at];
  if (at === 1 || (next !== undefined && !next.startsWith("--"))) return args;
  if (args.includes("--all") || args.includes("--dry-run")) return args;
  const chosen = batchesToRun(store);
  return [...args.slice(0, at), "all" in chosen ? "--all" : chosen.batch, ...args.slice(at)];
}

export function thurcast(at: Side, ...args: string[]) {
  const done = spawnSync(process.execPath, [CLI, "--config", at.config, ...withItsBatches(at.world.store, args)], {
    env: at.world.env,
    encoding: "utf8",
    timeout: 300_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

export function answer<Report>(at: Side, ...args: string[]): Report {
  const done = thurcast(at, "--json", ...args);
  assert.equal(done.code, 0, `${args.join(" ")}: exit ${done.code}\n${done.stdout}\n${done.stderr}`);
  return JSON.parse(done.stdout) as Report;
}

export function refusal(at: Side, ...args: string[]): { code: number | null; error: string } {
  const done = thurcast(at, "--json", ...args);
  assert.notEqual(done.code, 0, `${args.join(" ")} was not refused: ${done.stdout}`);
  return { code: done.code, error: (JSON.parse(done.stderr) as { error: string }).error };
}

export function lines(at: Side, ...args: string[]): string {
  const done = thurcast(at, "--text", ...args);
  assert.equal(done.code, 0, `${args.join(" ")}: exit ${done.code}\n${done.stdout}\n${done.stderr}`);
  return done.stdout;
}

export function fileOf(name: string, content: unknown): string {
  const file = join(tempDir("command-file"), name);
  writeFileSync(file, JSON.stringify(content));
  return file;
}

export function emptyProject(): Side {
  const at = { world: makeWorld({ initialised: false }), config: join(tempDir("command-config"), "dashboard.json") };
  answer(at, "project", "create", "demo", "--name", "Demo", "--profile", "generic", "--store", at.world.store);
  return at;
}

export function projectWithRules(): Side {
  const at = emptyProject();
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  config.projects[0].project_config = fileOf("project.json", PROFILE);
  writeFileSync(at.config, JSON.stringify(config));
  return at;
}

export function snapshot(folder: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: "utf8" })
      .filter((file) => statSync(join(folder, file)).isFile())
      .map((file) => [file, readFileSync(join(folder, file), "base64")]),
  );
}

export function shownIn(sheet: unknown, stage?: string, round?: string): string[] {
  const { seen } = sheet as { seen: { stage: string; round: string; seen: string }[] };
  const isIt = (each: { stage: string; round: string }) =>
    (stage === undefined || each.stage === stage) && (round === undefined || each.round === round);
  return ["--seen", seen.find(isIt)?.seen ?? ""];
}

export function shownNow(at: Side, asset: string, stage: string, sheet = "asset"): string[] {
  return shownIn(answer(at, "sheet", sheet, asset), stage);
}
