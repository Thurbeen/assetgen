import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { Starter } from "../../src/rental/allowance.ts";
import type { Batch } from "../../src/runner/schema.ts";
import { makeWorld, stage, type World } from "../runner/support.ts";
import { standInModel } from "../stages/stand-in-model.ts";
import type { FakeBehaviour, FakeState } from "./fake-provider.ts";

const FAKE_PROVIDER = join(import.meta.dirname, "fake-provider.ts");

export const RTX_4090 = "NVIDIA GeForce RTX 4090";
export const PRICE_PER_HOUR = 0.89;
export const STARTUP_SECONDS = 60;
export const SECONDS_PER_JOB = 300;

export type Provider = {
  url: string;
  state: () => Promise<FakeState>;
  behave: (behaviour: Partial<FakeBehaviour>) => Promise<void>;
  seedPod: (name: string) => Promise<void>;
};

export async function startProvider(
  t: TestContext,
  behaviour: Partial<FakeBehaviour> = {},
  apiKey = "test-key",
): Promise<Provider> {
  const child = spawn(process.execPath, [FAKE_PROVIDER, apiKey], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.once("data", (line: Buffer) => resolve((JSON.parse(line.toString()) as { port: number }).port));
    child.once("exit", (code) => reject(new Error(`the fake provider ended with ${code}`)));
  });
  const root = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: object) =>
    void (await fetch(`${root}${path}`, { method: "POST", body: JSON.stringify(body) }));
  const provider: Provider = {
    url: `${root}/v2`,
    state: async () => (await (await fetch(`${root}/_fake/state`)).json()) as FakeState,
    behave: (more) => post("/_fake/behaviour", more),
    seedPod: (name) => post("/_fake/pods", { name, image: "someone/else:1", gpu: { id: RTX_4090 } }),
  };
  await provider.behave({ prices: { [RTX_4090]: { secure: PRICE_PER_HOUR, community: 0.5 } }, ...behaviour });
  return provider;
}

export type RentalSettings = {
  enabled?: boolean;
  ceiling?: number;
  agentCap?: number;
  minComputeShare?: number;
  idleWindowSeconds?: number;
  baseUrl?: string;
  prices?: Record<string, number>;
  startTimeoutSeconds?: number;
  pollMs?: number;
  maxInstanceSeconds?: number;
  gpuWaitSeconds?: number;
  gpuRetrySeconds?: number;
};

export function writeSettings(world: World, rentals: RentalSettings | undefined) {
  writeFileSync(
    join(world.store, "_pipeline", "settings.json"),
    JSON.stringify({ version: 2, ...(rentals ? { rentals } : {}) }),
  );
}

export const enabled = (provider: Provider, more: RentalSettings = {}): RentalSettings => ({
  enabled: true,
  ceiling: 100,
  agentCap: 100,
  baseUrl: provider.url,
  pollMs: 10,
  ...more,
});

export type Account = {
  id: string;
  provider: string;
  label: string;
  baseUrl?: string;
  ceiling?: number;
  enabled: boolean;
};

export function writeAccountSettings(
  world: World,
  rentals: RentalSettings & { accounts: Account[]; order?: string[] },
) {
  writeFileSync(join(world.store, "_pipeline", "settings.json"), JSON.stringify({ version: 3, rentals }));
}

export function fakeKeychain(t: { after: (cleanup: () => void) => void }, env: NodeJS.ProcessEnv) {
  const root = mkdtempSync(join(tmpdir(), "thurcast-keychain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = join(root, "secret-tool");
  writeFileSync(
    tool,
    `#!/bin/sh
command=$1; shift
[ "$command" = store ] && shift 2
entry='${root}/entry'; for a in "$@"; do entry="$entry-$a"; done
case "$command" in
  store) command -p cat > "$entry";;
  lookup) command -p cat "$entry" 2>/dev/null || exit 1;;
  clear) command -p rm -f "$entry";;
  *) exit 2;;
esac
`,
  );
  chmodSync(tool, 0o755);
  env["THURCAST_SECRET_TOOL"] = tool;
  env["THURCAST_KEYCHAIN_SERVICE"] = "thurcast-test";
  return {
    entries: () => readdirSync(root).filter((file) => file.startsWith("entry-")),
    seed: (attributes: string[], key: string) => writeFileSync(join(root, ["entry", ...attributes].join("-")), key),
  };
}

export function rentalWorld(): World {
  const world = makeWorld();
  world.env["RUNPOD_API_KEY"] = "test-key";
  return world;
}

type Rental = NonNullable<Batch["workers"][string]["rental"]>;

export const rentedWorker = (rental: Partial<Rental> = {}): Batch["workers"][string] => ({
  transport: { kind: "http", url: "http://127.0.0.1:9", poll_ms: 5 },
  tool: { name: "fake-gpu", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 24000 } },
  rental: {
    image: "ghcr.io/example/shape:1",
    gpu_type: RTX_4090,
    port: 8188,
    startup_seconds: STARTUP_SECONDS,
    seconds_per_job: SECONDS_PER_JOB,
    poll_ms: 5,
    ...rental,
  },
});

export function rentedBatch(
  name: string,
  assets: string[],
  params: Record<string, unknown> = {},
  more: Partial<Batch> = {},
): Batch {
  return {
    version: 2,
    name,
    project: "Fixture",
    round: "r1",
    workers: { gpu: rentedWorker() },
    stages: [stage("shape", { worker: "gpu", placement: "rented", params })],
    assets: assets.map((id) => ({ id, kind: "prop", params: {} })),
    ...more,
  };
}

export const projectedCost = (jobs: number, pricePerHour = PRICE_PER_HOUR) =>
  (pricePerHour * (STARTUP_SECONDS + jobs * SECONDS_PER_JOB)) / 3600;

export function readJsonFile<Document>(path: string): Document {
  return JSON.parse(readFileSync(path, "utf8")) as Document;
}

export function instanceRecords(world: World): {
  name: string;
  gpu_type: string;
  provider: string;
  account?: string;
  id: string | null;
  batch: string;
  ended?: string;
  created_at: string;
  running_at: string | null;
  deleted_at: string | null;
  stop_at?: string;
  price_per_hour: number;
  jobs: number;
  started_by?: Starter;
  transfers?: { files: number; bytes: number; retries: number; seconds?: number };
}[] {
  const dir = join(world.store, "_pipeline", "rentals", "instances");
  if (!existsSync(dir)) return [];
  const records = readdirSync(dir).filter((file) => file.endsWith(".json"));
  return records.map((file) => readJsonFile(join(dir, file)));
}

export const creations = (state: FakeState) =>
  state.requests.filter((request) => request.method === "POST" && request.path === "/v2/pods");

export function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value, found none");
  return value;
}

const CUTOUT_MODEL = standInModel(32);

export function standInCutout(world: World): Record<string, unknown> {
  const cache = join(world.env["HOME"] ?? "", ".cache", "thurcast", "models");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, `${CUTOUT_MODEL.sha256}.onnx`), CUTOUT_MODEL.bytes);
  return {
    model: {
      name: "stand-in",
      url: "http://127.0.0.1:9/never-fetched.onnx",
      revision: "stand-in",
      sha256: CUTOUT_MODEL.sha256,
      size: CUTOUT_MODEL.size,
    },
  };
}

export function sayTheMachinesEndedAnHourAgo(world: World) {
  const folder = join(world.store, "_pipeline", "rentals", "instances");
  const anHourAgo = new Date(Date.now() - 3_600_000).toISOString();
  for (const file of readdirSync(folder)) {
    const record = readJsonFile<object>(join(folder, file));
    const times = { created_at: anHourAgo, running_at: anHourAgo, deleted_at: anHourAgo };
    writeFileSync(join(folder, file), JSON.stringify({ ...record, ...times }));
  }
}
