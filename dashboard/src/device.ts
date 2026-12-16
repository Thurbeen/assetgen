import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import { gpuUsers } from "./monitor.ts";

const run = promisify(execFile);
const HISTORY_POINTS = 120;
const NVIDIA_TIMEOUT_MS = 3000;
const CPU_SENSORS = ["k10temp", "coretemp", "zenpower", "cpu_thermal", "cpu-thermal"];
const GPU_QUERY = [
  "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit",
  "--format=csv,noheader,nounits",
];

type DeviceSettings = NonNullable<Config["device"]>;

type CpuTimes = { name: string; busy: number; total: number };

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function cpuTimes(proc: string): CpuTimes[] {
  return (readText(join(proc, "stat")) ?? "")
    .split("\n")
    .filter((line) => /^cpu\d*\s/.test(line))
    .map((line) => {
      const [name, ...fields] = line.trim().split(/\s+/);
      const values = fields.slice(0, 8).map(Number);
      const total = values.reduce((sum, v) => sum + v, 0);
      return { name, busy: total - values[3] - (values[4] ?? 0), total };
    });
}

const percent = (now: CpuTimes, before: CpuTimes | undefined) => {
  const total = now.total - (before?.total ?? 0);
  const busy = now.busy - (before?.busy ?? 0);
  return total > 0 && busy >= 0 ? Math.min(100, Math.round((busy / total) * 1000) / 10) : 0;
};

function meminfo(proc: string): Record<string, number> {
  const values: Record<string, number> = {};
  for (const line of (readText(join(proc, "meminfo")) ?? "").split("\n")) {
    const match = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (match) values[match[1]] = Number(match[2]) * 1024;
  }
  return values;
}

function cpuTemperature(sys: string): number | undefined {
  const hwmon = join(sys, "class", "hwmon");
  let entries: string[];
  try {
    entries = readdirSync(hwmon).sort();
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!CPU_SENSORS.includes((readText(join(hwmon, entry, "name")) ?? "").trim())) continue;
    const milli = Number(readText(join(hwmon, entry, "temp1_input")));
    if (Number.isFinite(milli)) return milli / 1000;
  }
  return undefined;
}

function disk(path: string) {
  try {
    const fs = statfsSync(path);
    return { path, total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
  } catch {
    return undefined;
  }
}

const number = (text: string | undefined) => {
  const value = Number(text?.trim());
  return Number.isFinite(value) ? value : undefined;
};

async function gpuMetrics(command: string[]) {
  try {
    const { stdout } = await run(command[0], [...command.slice(1), ...GPU_QUERY], {
      timeout: NVIDIA_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [name, utilisation, memoryUsed, memoryTotal, temperature, power, powerLimit] = stdout
      .trim()
      .split("\n")[0]
      .split(",")
      .map((v) => v.trim());
    return {
      available: true,
      name,
      utilisation: number(utilisation),
      memoryUsed: number(memoryUsed),
      memoryTotal: number(memoryTotal),
      temperature: number(temperature),
      power: number(power),
      powerLimit: number(powerLimit),
    };
  } catch (error) {
    const output = `${(error as { stdout?: string }).stdout ?? ""}\n${(error as { stderr?: string }).stderr ?? ""}`;
    const reason =
      output
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean) ??
      ((error as { code?: string }).code === "ENOENT" ? "nvidia-smi not found" : "nvidia-smi failed");
    return { available: false, reason };
  }
}

export type DeviceSample = Awaited<ReturnType<typeof sample>>;

async function sample(settings: DeviceSettings, store: string, before: CpuTimes[]) {
  const times = cpuTimes(settings.proc);
  const previous = new Map(before.map((t) => [t.name, t]));
  const [overall, ...cores] = times.map((t) => percent(t, previous.get(t.name)));
  const memory = meminfo(settings.proc);
  const users = gpuUsers();
  return {
    times,
    at: Date.now(),
    cpu: { overall: overall ?? 0, cores, temperature: cpuTemperature(settings.sys) },
    memory: {
      total: memory.MemTotal ?? 0,
      used: (memory.MemTotal ?? 0) - (memory.MemAvailable ?? memory.MemFree ?? 0),
      swapTotal: memory.SwapTotal ?? 0,
      swapUsed: (memory.SwapTotal ?? 0) - (memory.SwapFree ?? 0),
    },
    disk: disk(store),
    uptime: Math.floor(number(readText(join(settings.proc, "uptime"))?.split(" ")[0]) ?? 0),
    gpu: { ...(await gpuMetrics(settings.nvidiaSmi)), busy: users.length > 0, users },
  };
}

export function watchDevice(config: Config): () => unknown {
  const settings = config.device;
  if (!settings) return () => undefined;
  let latest: DeviceSample | undefined;
  const history = {
    cpu: [] as number[],
    memory: [] as number[],
    gpu: [] as (number | null)[],
    vram: [] as (number | null)[],
  };
  const push = <T>(series: T[], value: T) => {
    series.push(value);
    if (series.length > HISTORY_POINTS) series.shift();
  };
  let sampling = false;
  const tick = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const next = await sample(settings, config.store, latest?.times ?? []);
      latest = next;
      push(history.cpu, next.cpu.overall);
      push(history.memory, next.memory.total ? Math.round((next.memory.used / next.memory.total) * 1000) / 10 : 0);
      push(history.gpu, "utilisation" in next.gpu && next.gpu.utilisation !== undefined ? next.gpu.utilisation : null);
      push(
        history.vram,
        "memoryTotal" in next.gpu && next.gpu.memoryTotal && next.gpu.memoryUsed !== undefined
          ? Math.round((next.gpu.memoryUsed / next.gpu.memoryTotal) * 1000) / 10
          : null,
      );
    } catch (error) {
      console.error(error);
    } finally {
      sampling = false;
    }
  };
  void tick();
  setInterval(tick, settings.sampleSeconds * 1000).unref();
  return () => {
    if (!latest) return { pending: true };
    const { times: _times, ...shown } = latest;
    return { ...shown, history };
  };
}
