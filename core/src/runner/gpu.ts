import { execFile } from "node:child_process";

export type GpuUser = { pid: number; name: string; used_mib: number };

export type Card = { name: string; memory_mib: number };

export type GpuState = { total_vram_mib: number | null; users: GpuUser[]; card?: Card };

export type GpuProbe = () => Promise<GpuState>;

export const IDLE_BELOW_MIB = 256;
const PROBE_TIMEOUT_MS = 10_000;

const NO_GPU: GpuState = { total_vram_mib: null, users: [] };

function nvidiaSmi(query: string, env: NodeJS.ProcessEnv): Promise<string[][] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      [query, "--format=csv,noheader,nounits"],
      { env, timeout: PROBE_TIMEOUT_MS },
      (error, stdout) => {
        if (error) return resolve(undefined);
        resolve(
          stdout
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => line.split(",").map((cell) => cell.trim())),
        );
      },
    );
  });
}

function onlyKindOfCard(cards: string[][]): Card | undefined {
  const [first = [], ...others] = cards;
  const [memory, name] = first;
  if (!name || others.some((other) => other[0] !== memory || other[1] !== name)) return undefined;
  return { name, memory_mib: Number(memory) };
}

export function nvidiaSmiProbe(env: NodeJS.ProcessEnv = process.env): GpuProbe {
  return async () => {
    const cards = await nvidiaSmi("--query-gpu=memory.total,name", env);
    const total = Number(cards?.[0]?.[0]);
    const apps = await nvidiaSmi("--query-compute-apps=pid,process_name,used_memory", env);
    if (!cards || !apps || !Number.isFinite(total)) return NO_GPU;
    const usedOrWholeCard = (used: string | undefined) => (Number.isFinite(Number(used)) ? Number(used) : total);
    const card = onlyKindOfCard(cards);
    return {
      ...(card ? { card } : {}),
      total_vram_mib: total,
      users: apps.map(([pid, name, used]) => ({ pid: Number(pid), name: name ?? "", used_mib: usedOrWholeCard(used) })),
    };
  };
}

export const busyUsers = (state: GpuState): GpuUser[] => state.users.filter((user) => user.used_mib >= IDLE_BELOW_MIB);
