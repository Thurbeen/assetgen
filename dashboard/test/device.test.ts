import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");
const NVML_ERROR = "Failed to initialize NVML: Driver/library version mismatch\nNVML library version: 590.48";
const GPU_CSV = "NVIDIA GeForce RTX 2080, 87, 6120, 8192, 71, 182.40, 215.00\n";

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const stat = (cpu0: number[], cpu1: number[]) => {
  const total = cpu0.map((v, i) => v + cpu1[i]);
  return [`cpu  ${total.join(" ")}`, `cpu0 ${cpu0.join(" ")}`, `cpu1 ${cpu1.join(" ")}`, "intr 1", ""].join("\n");
};

type Device = {
  cpu: { overall: number; cores: number[]; temperature?: number };
  memory: { total: number; used: number; swapTotal: number; swapUsed: number };
  disk: { total: number; free: number };
  uptime: number;
  gpu: {
    available: boolean;
    reason?: string;
    name?: string;
    utilisation?: number;
    memoryUsed?: number;
    memoryTotal?: number;
    temperature?: number;
    power?: number;
    powerLimit?: number;
    busy: boolean;
  };
  history: { cpu: number[]; memory: number[]; gpu: number[] };
};

describe("device metrics", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let plainBase: string;
  let plain: ChildProcess;
  const proc = () => join(root, "proc");
  const device = async () => (await fetch(`${base}/api/device`)).json() as Promise<Device>;
  const deviceWhen = async (ready: (d: Device) => boolean, deadlineMs = 15_000): Promise<Device> => {
    const deadline = Date.now() + deadlineMs;
    for (;;) {
      const d = await device();
      if (ready(d) || Date.now() > deadline) return d;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const nvidia = (mode: "error" | "ok" | "hang") => writeFileSync(join(root, "nvidia-mode"), mode);

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-device-"));
    const store = join(root, "store");
    put(join(store, "_pipeline", "coverage.json"), JSON.stringify({ rows: [] }));
    put(join(proc(), "stat"), stat([100, 0, 100, 800, 0, 0, 0, 0], [300, 0, 100, 600, 0, 0, 0, 0]));
    put(
      join(proc(), "meminfo"),
      "MemTotal:       32000000 kB\nMemFree:         2000000 kB\nMemAvailable:   24000000 kB\nSwapTotal:       8000000 kB\nSwapFree:        6000000 kB\n",
    );
    put(join(proc(), "uptime"), "93784.52 180000.00\n");
    put(join(root, "sys", "class", "hwmon", "hwmon0", "name"), "nvme\n");
    put(join(root, "sys", "class", "hwmon", "hwmon0", "temp1_input"), "41000\n");
    put(join(root, "sys", "class", "hwmon", "hwmon3", "name"), "k10temp\n");
    put(join(root, "sys", "class", "hwmon", "hwmon3", "temp1_input"), "63500\n");
    const smi = join(root, "nvidia-smi");
    writeFileSync(
      smi,
      `#!/bin/sh\nif [ "$(cat ${join(root, "nvidia-mode")})" = hang ]; then trap '' TERM; echo started >> ${join(root, "hung")}; sleep 30; fi\nif [ "$(cat ${join(root, "nvidia-mode")})" = ok ]; then printf '${GPU_CSV.trim()}\\n'; exit 0; fi\nprintf '%s\\n' "${NVML_ERROR.split("\n")[0]}" "${NVML_ERROR.split("\n")[1]}"\nexit 18\n`,
    );
    chmodSync(smi, 0o755);
    nvidia("error");
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        store,
        progress: { coverage: "_pipeline/coverage.json" },
        device: { proc: proc(), sys: join(root, "sys"), nvidia_smi: [smi], sample_seconds: 1 },
      }),
    );
    const bare = join(root, "bare.json");
    writeFileSync(bare, JSON.stringify({ store, progress: { coverage: "_pipeline/coverage.json" } }));
    const port = await freePort();
    const plainPort = await freePort();
    base = `http://127.0.0.1:${port}`;
    plainBase = `http://127.0.0.1:${plainPort}`;
    server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], { stdio: "ignore" });
    plain = spawn(process.execPath, [SERVER, "--config", bare, "--port", String(plainPort)], { stdio: "ignore" });
    for (const url of [`${base}/api/summary`, `${plainBase}/api/summary`]) {
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          await fetch(url);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  });

  after(() => {
    server?.kill();
    plain?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("device metrics are off unless configured", async () => {
    assert.equal((await fetch(`${plainBase}/api/device`)).status, 404);
    assert.equal(((await (await fetch(`${plainBase}/api/summary`)).json()) as { device: boolean }).device, false);
    assert.equal(((await (await fetch(`${base}/api/summary`)).json()) as { device: boolean }).device, true);
  });

  test("CPU, memory, swap, disk and uptime come from procfs, sysfs and the store's filesystem", async () => {
    const d = await device();
    assert.deepEqual(d.cpu.cores, [20, 40]);
    assert.equal(d.cpu.overall, 30);
    assert.equal(d.cpu.temperature, 63.5);
    assert.equal(d.memory.total, 32000000 * 1024);
    assert.equal(d.memory.used, 8000000 * 1024);
    assert.equal(d.memory.swapUsed, 2000000 * 1024);
    assert.equal(d.uptime, 93784);
    assert.ok(d.disk.total > 0 && d.disk.free > 0 && d.disk.free <= d.disk.total);
  });

  test("an NVML failure reports the GPU metrics unavailable with its reason, and keeps the busy signal", async () => {
    const d = await device();
    assert.equal(d.gpu.available, false);
    assert.equal(d.gpu.reason, "Failed to initialize NVML: Driver/library version mismatch");
    assert.equal(typeof d.gpu.busy, "boolean");
  });

  test("once nvidia-smi works, GPU metrics and a live history follow", async () => {
    nvidia("ok");
    put(join(proc(), "stat"), stat([150, 0, 150, 800, 0, 0, 0, 0], [400, 0, 100, 600, 0, 0, 0, 0]));
    const d = await deviceWhen(
      (sample) =>
        sample.gpu.available && sample.history.gpu.at(-1) === 87 && sample.cpu.cores.every((core) => core === 100),
    );
    assert.equal(d.gpu.available, true);
    assert.deepEqual(
      {
        name: d.gpu.name,
        utilisation: d.gpu.utilisation,
        memoryUsed: d.gpu.memoryUsed,
        memoryTotal: d.gpu.memoryTotal,
        temperature: d.gpu.temperature,
        power: d.gpu.power,
        powerLimit: d.gpu.powerLimit,
      },
      {
        name: "NVIDIA GeForce RTX 2080",
        utilisation: 87,
        memoryUsed: 6120,
        memoryTotal: 8192,
        temperature: 71,
        power: 182.4,
        powerLimit: 215,
      },
    );
    assert.deepEqual(d.cpu.cores, [100, 100]);
    assert.ok(d.history.cpu.length >= 2);
    assert.equal(d.history.gpu.at(-1), 87);
    assert.ok(d.history.gpu.slice(0, -1).every((v) => v === null || typeof v === "number"));
  });

  test("a hung nvidia-smi is killed and never piles up", async () => {
    nvidia("hang");
    await new Promise((r) => setTimeout(r, 7000));
    const started = existsSync(join(root, "hung"))
      ? readFileSync(join(root, "hung"), "utf8").trim().split("\n").length
      : 0;
    assert.ok(started >= 1 && started <= 2, `started ${started} times in 7 s`);
    const running = spawnSync("pgrep", ["-f", join(root, "nvidia-smi")], { encoding: "utf8" })
      .stdout.trim()
      .split("\n")
      .filter(Boolean);
    assert.ok(running.length <= 1, `${running.length} nvidia-smi still running`);
    nvidia("ok");
  });
});
