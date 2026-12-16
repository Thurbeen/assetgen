import { execFileSync } from "node:child_process";
import { existsSync, globSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Config } from "./config.ts";

export const CUDA_DEVICE = "/dev/nvidia-uvm";
const HOUR_MS = 3_600_000;
const LATEST_IMAGES = 18;
const WEEK_HOURS = 168;

export function readJson<T>(path: string | undefined, fallback: T): T {
  if (!path) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function records<T>(value: unknown, required: string[]): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => isRecord(item) && required.every((key) => typeof item[key] === "string")) as T[];
}

export const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

type Process = { pid: number; args: string[] };

export function processes(): Process[] {
  const found: Process[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      found.push({
        pid: Number(name),
        args: readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean),
      });
    } catch {}
  }
  return found;
}

function processEnv(pid: number): Record<string, string> {
  try {
    const pairs = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
    return Object.fromEntries(
      pairs.filter((p) => p.includes("=")).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]),
    );
  } catch {
    return {};
  }
}

export type Image = { path: string; asset: string; round: string; view: string; mtime: number };

export function generatedImages(config: Config): Image[] {
  const images: Image[] = [];
  for (const path of globSync("*/work/*/*.png", { cwd: config.store })) {
    try {
      const [asset, , round, file] = path.split("/");
      images.push({
        path,
        asset,
        round,
        view: viewOfFile(file) ?? basename(file, ".png"),
        mtime: statSync(join(config.store, path)).mtimeMs,
      });
    } catch {}
  }
  return images.sort((a, b) => b.mtime - a.mtime);
}

export const VIEW_ORDER = ["front", "back", "left", "right", "top"] as const;

export function rigPoseViewOfFile(file: string): string | undefined {
  const match = /^rig_pose(?:_(back|left|right|top))?\.png$/.exec(file);
  return match ? (match[1] ?? "front") : undefined;
}

export function viewOfFile(file: string): string | undefined {
  if (file === "concept.png") return "front";
  const match = /^concept_(back|left|right|top)\.png$/.exec(file);
  return match?.[1];
}

type ManifestAsset = { id: string; views?: string[]; description?: string; kind?: string };
type Manifest = { round?: string; assets?: ManifestAsset[] };

export function manifestProgress(config: Config, name: string): { expected: number; present: number } {
  const dir = config.progress.manifests;
  const manifest = readJson<Manifest>(dir && join(dir, `${name}.json`), {});
  let expected = 0;
  let present = 0;
  for (const asset of records<ManifestAsset>(manifest.assets, ["id"])) {
    const wanted = ["concept.png", ...strings(asset.views).map((side) => `concept_${side}.png`)];
    const work = join(config.store, asset.id, "work", manifest.round ?? name);
    expected += wanted.length;
    present += wanted.filter((file) => existsSync(join(work, file))).length;
  }
  return { expected, present };
}

export type QueueRow = { name: string; state: "done" | "running" | "queued"; expected: number; present: number };

export function pipelineState(config: Config, procs: Process[]) {
  const { running, driver, driverEnv, queueFile, done } = config.progress;
  let current: string | undefined;
  let driverPid: number | undefined;
  for (const { pid, args } of procs) {
    const joined = args.join(" ");
    const match = running?.exec(joined);
    if (match) current = match[1];
    if (driver && joined.includes(driver)) driverPid = pid;
  }
  let queue: string[] = [];
  let source = "no queue configured or found";
  if (driverPid && driverEnv) {
    queue = (processEnv(driverPid)[driverEnv] ?? "").split(/\s+/).filter(Boolean);
    source = `${driver} (pid ${driverPid})`;
  } else if (queueFile && existsSync(queueFile)) {
    queue = readFileSync(queueFile, "utf8").split(/\s+/).filter(Boolean);
    source = `${basename(queueFile)} (${driver ?? "no driver"} not running)`;
  }
  const rows: QueueRow[] = queue.map((name) => {
    const state = done && existsSync(join(done, `${name}.done`)) ? "done" : name === current ? "running" : "queued";
    return { name, state, ...manifestProgress(config, name) };
  });
  const remaining = rows.filter((r) => r.state !== "done").reduce((sum, r) => sum + r.expected - r.present, 0);
  return { current, currentProgress: current ? manifestProgress(config, current) : undefined, source, rows, remaining };
}

export const gpuUsers = (procs: Process[] = processes()) => {
  const users: { pid: number; command: string }[] = [];
  for (const { pid, args } of procs) {
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    if (fds.some((fd) => safeReadlink(`/proc/${pid}/fd/${fd}`) === CUDA_DEVICE)) {
      users.push({
        pid,
        command: args
          .map((a) => basename(a))
          .join(" ")
          .slice(0, 160),
      });
    }
  }
  return users;
};

export function gpuState(procs: Process[], askDriver = true) {
  const users = gpuUsers(procs);
  return { busy: users.length > 0, users, detail: askDriver ? driverDetail() : "details in the device panel" };
}

function driverDetail(): string {
  try {
    return execFileSync(
      "nvidia-smi",
      ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader"],
      {
        timeout: 3000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  } catch (error) {
    const output = String((error as { stdout?: string }).stdout ?? "").trim();
    return output.split("\n")[0] || "nvidia-smi unavailable";
  }
}

function safeReadlink(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

export function throughput(images: Image[], now: number) {
  const hourly = new Array<number>(WEEK_HOURS).fill(0);
  for (const { mtime } of images) {
    const age = Math.floor((now - mtime) / HOUR_MS);
    if (age >= 0 && age < WEEK_HOURS) hourly[WEEK_HOURS - 1 - age] += 1;
  }
  return { hourly, lastHour: images.filter((i) => now - i.mtime < HOUR_MS).length, total: images.length };
}

export type CoverageRow = { id: string; kind: string; status: string; round?: string; present: string[] };
type Coverage = { total?: number; covered?: number; partial?: number; missing?: number; rows?: unknown };

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const count = (value: unknown): number => (typeof value === "number" ? value : 0);

function readCoverage(config: Config) {
  const data = readJson<Coverage | null>(config.progress.coverage, null);
  const rows = records<Record<string, unknown>>(data?.rows, ["id"]).map(
    (row): CoverageRow => ({
      id: row.id as string,
      kind: text(row.kind) ?? "other",
      status: text(row.status) ?? "missing",
      round: text(row.round),
      present: strings(row.present),
    }),
  );
  return { data: data ?? {}, rows };
}

export const coverageRows = (config: Config): CoverageRow[] => readCoverage(config).rows;

export function coverage(config: Config) {
  const { data, rows } = readCoverage(config);
  const byKind: Record<string, Record<string, number>> = {};
  for (const row of rows) {
    byKind[row.kind] ??= { covered: 0, partial: 0, missing: 0 };
    byKind[row.kind][row.status] = (byKind[row.kind][row.status] ?? 0) + 1;
  }
  return {
    total: count(data.total),
    covered: count(data.covered),
    partial: count(data.partial),
    missing: count(data.missing),
    byKind,
  };
}

export function monitor(config: Config) {
  const now = Date.now();
  const procs = processes();
  const images = generatedImages(config);
  return {
    at: now,
    coverage: coverage(config),
    pipeline: pipelineState(config, procs),
    gpu: gpuState(procs, !config.device),
    throughput: throughput(images, now),
    latest: images.slice(0, LATEST_IMAGES),
  };
}
