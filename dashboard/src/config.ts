import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Notify = { name: string; command: string[]; intro: string };

export type Config = {
  store: string;
  title: string;
  kinds: Record<string, string>;
  progress: {
    coverage?: string;
    manifests?: string;
    done?: string;
    running?: RegExp;
    driver?: string;
    driverEnv?: string;
    queueFile?: string;
  };
  qa: { findings?: string; reviewed?: string };
  review: { decisions?: string; notify: Notify[]; views: Record<string, string[]> };
  fleet?: { command: string[]; requestLabel?: string };
  palette?: Palette;
  device?: { proc: string; sys: string; nvidiaSmi: string[]; sampleSeconds: number };
};

export type Swatch = { role: string; name: string; hex: string };
export type Palette = {
  colours: Swatch[];
  accents: { name: string; hex: string }[];
  assign?: "crc32";
  proposals?: string;
  notify: Notify[];
};

type Raw = {
  store?: string;
  title?: string;
  kinds?: Record<string, string>;
  progress?: Record<string, string>;
  qa?: Record<string, string>;
  review?: {
    decisions?: string;
    views?: Record<string, string[]>;
    notify?: { name: string; command: string[]; intro?: string }[];
  };
  fleet?: { command?: string[]; request_label?: string };
  device?: { proc?: string; sys?: string; nvidia_smi?: string[]; sample_seconds?: number };
  palette?: {
    colours?: Swatch[];
    accents?: { name: string; hex: string }[];
    assign?: string;
    proposals?: string;
    notify?: { name: string; command: string[]; intro?: string }[];
  };
};

const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

export function loadConfig(configPath: string | undefined, storeFlag: string | undefined): Config {
  const raw: Raw = configPath ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  const storeValue = storeFlag ?? process.env.ASSETGEN_STORE ?? raw.store;
  if (!storeValue) throw new Error('the dashboard needs a store: --store, ASSETGEN_STORE or "store" in the config');
  const store = expandHome(storeValue);
  const under = (value?: string) => {
    if (!value) return undefined;
    const path = expandHome(value);
    return isAbsolute(path) ? path : join(store, path);
  };
  const progress = raw.progress ?? {};
  const qa = raw.qa ?? {};
  return {
    store,
    title: raw.title ?? "assetgen",
    kinds: raw.kinds ?? {},
    progress: {
      coverage: under(progress.coverage),
      manifests: under(progress.manifests),
      done: under(progress.done),
      running: progress.running ? new RegExp(progress.running) : undefined,
      driver: progress.driver,
      driverEnv: progress.driver_env,
      queueFile: under(progress.queue_file),
    },
    qa: { findings: under(qa.findings), reviewed: under(qa.reviewed) },
    review: {
      decisions: under(raw.review?.decisions),
      views: raw.review?.views ?? {},
      notify: (raw.review?.notify ?? []).map((n) => ({ name: n.name, command: n.command, intro: n.intro ?? "" })),
    },
    fleet: raw.fleet?.command?.length
      ? { command: raw.fleet.command, requestLabel: raw.fleet.request_label }
      : undefined,
    device: raw.device
      ? {
          proc: raw.device.proc ?? "/proc",
          sys: raw.device.sys ?? "/sys",
          nvidiaSmi: raw.device.nvidia_smi?.length ? raw.device.nvidia_smi : ["nvidia-smi"],
          sampleSeconds: Math.max(1, raw.device.sample_seconds ?? 5),
        }
      : undefined,
    palette: raw.palette
      ? {
          colours: raw.palette.colours ?? [],
          accents: raw.palette.accents ?? [],
          assign: raw.palette.assign === "crc32" ? "crc32" : undefined,
          proposals: under(raw.palette.proposals),
          notify: (raw.palette.notify ?? []).map((n) => ({ name: n.name, command: n.command, intro: n.intro ?? "" })),
        }
      : undefined,
  };
}
