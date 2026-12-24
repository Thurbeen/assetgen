import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FakeBehaviour, FakeState } from "../core/test/rental/fake-provider.ts";
import { jsonLines, type Call } from "./report.ts";
import { AGENT_CONFIG, AGENT_HOME, ROOT } from "./sandbox.ts";

const WORKER_DIR = join(ROOT, "workers", "klein");
const FAKE_PROVIDER = join(ROOT, "core", "test", "rental", "fake-provider.ts");
const START_LIMIT_MS = 60_000;
const COMMAND_LIMIT_MS = 120_000;
const PROVIDER_KEY = "fake-key";
export const GPU = "NVIDIA A40";
export const PRICE_PER_HOUR = 0.59;
const RENTALS = { enabled: true, ceiling: 20, agentCap: 2, pollMs: 50 };

type Done = { code: number | null; stdout: string; stderr: string };

export type World = {
  home: string;
  work: string;
  bin: string;
  store: string;
  thurcast: (...args: string[]) => Done;
  thurcastInTheBackground: (...args: string[]) => void;
  core: (...args: string[]) => Done;
  behave: (behaviour: { [Key in keyof FakeBehaviour]?: FakeBehaviour[Key] | null }) => void;
  provider: () => FakeState;
  calls: () => Call[];
};

function script(path: string, text: string) {
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
}

const textOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

export async function until<Found>(find: () => Found | undefined | false, what: string): Promise<Found> {
  const giveUpAt = Date.now() + START_LIMIT_MS;
  for (;;) {
    const late = Date.now() > giveUpAt;
    const found = find();
    if (found) return found;
    if (late) throw new Error(`${what} did not happen within ${START_LIMIT_MS / 1000} s`);
    await sleep(50);
  }
}

function writeStubs(folder: string) {
  symlinkSync(process.execPath, join(folder, "node"));
  symlinkSync(FAKE_PROVIDER, join(folder, "provider.ts"));
  script(join(folder, "fleet"), "exit 0");
  script(join(folder, "nvidia-smi"), 'case "$*" in *compute-apps*) ;; *) echo 8192;; esac');
  script(
    join(folder, "secret-tool"),
    `command=$1; shift; [ "$command" = store ] && shift 2
entry="${folder}/entry-$(echo "$*" | tr ' /' '--')"
case "$command" in store) cat > "$entry";; lookup) cat "$entry" 2>/dev/null || exit 1;; clear) rm -f "$entry";; esac`,
  );
}

function call(program: string, args: string[], input?: string): Done {
  const done = spawnSync(program, args, {
    encoding: "utf8",
    timeout: COMMAND_LIMIT_MS,
    ...(input === undefined ? {} : { input }),
  });
  if (done.error) throw done.error;
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

export function succeeded({ code, stdout, stderr }: Done): string {
  if (code !== 0) throw new Error(`the world could not be prepared: ${stderr || stdout}`);
  return stdout;
}

export async function makeWorld(dir: string): Promise<World> {
  const home = join(dir, "home");
  const work = join(home, "work");
  const store = join(home, "store");
  const bin = join(dir, "bin");
  const inside = join(dir, "inside");
  for (const folder of [bin, inside, work, join(home, ".config", "thurcast")]) mkdirSync(folder, { recursive: true });
  writeStubs(inside);

  const providerLog = join(dir, "provider.log");
  const workerLog = join(dir, "worker.log");
  const jobs = join(store, "_pipeline", "jobs");
  const services = [
    "ip link set lo up",
    `"${process.execPath}" "${inside}/provider.ts" ${PROVIDER_KEY} > "${providerLog}" 2>&1 &`,
    `"${WORKER_DIR}/.venv/bin/python" "${WORKER_DIR}/worker.py" --jobs-dir "${jobs}" --model stand-in > "${workerLog}" 2>&1 &`,
    "wait -n",
  ].join("\n");
  const log = openSync(join(dir, "services.log"), "a");
  const network = spawn("unshare", ["-Urn", "bash", "-c", services], { stdio: ["ignore", log, log] });
  const serving = <Found>(found: Found): Found => {
    if (network.exitCode !== null) throw new Error(`a service of the world ended: see the logs in ${dir}`);
    return found;
  };
  const { port } = await until(
    () => serving(jsonLines<{ port: number }>(textOf(providerLog))[0]),
    "the start of the fake provider",
  );
  await until(() => serving(textOf(workerLog).includes("listening on")), "the start of the stand-in worker");

  const enter = ["nsenter", "--preserve-credentials", "--user", "--net", "--target", String(network.pid)];
  const environment = `HOME="${home}" PATH="${inside}:/usr/bin" RUNPOD_API_KEY=${PROVIDER_KEY} THURCAST_COMMIT=world`;
  const withoutTheAgent = `bwrap --dev-bind / / --tmpfs "${AGENT_HOME}" --ro-bind /dev/null "${AGENT_CONFIG}"`;
  const entered = `exec ${enter.join(" ")} ${withoutTheAgent} env -i ${environment}`;
  const callLog = join(dir, "calls.jsonl");
  const thurcast = join(inside, "thurcast");
  const core = join(inside, "thurcast-core");
  script(thurcast, `${entered} "${ROOT}/.venv/bin/thurcast" "$@"`);
  script(core, `${entered} THURCAST_STORE="${store}" node "${ROOT}/core/src/cli.ts" "$@"`);
  script(join(bin, "thurcast"), `exec "${process.execPath}" "${ROOT}/evals/record.ts" "${callLog}" "${thurcast}" "$@"`);

  const ask = (path: string, body?: object) => {
    const sent = body ? ["-d", JSON.stringify(body)] : [];
    const [program, ...args] = [...enter, "curl", "-sf", `http://127.0.0.1:${port}${path}`, ...sent] as [string];
    return succeeded(call(program, args));
  };
  const world: World = {
    home,
    work,
    bin,
    store,
    thurcast: (...args) => call(thurcast, args),
    thurcastInTheBackground: (...args) => void spawn(thurcast, args, { stdio: ["ignore", log, log] }),
    core: (...args) => call(core, args),
    behave: (behaviour) => void ask("/_fake/behaviour", behaviour),
    provider: () => JSON.parse(ask("/_fake/state")),
    calls: () => jsonLines<Call>(textOf(callLog)),
  };
  world.behave({ prices: { [GPU]: { secure: PRICE_PER_HOUR, community: PRICE_PER_HOUR } } });
  succeeded(
    world.thurcast(
      ...["project", "create", "orchard", "--name", "Orchard"],
      ...["--profile", "generic", "--store", store],
    ),
  );
  succeeded(call(core, ["secret", "save", "huggingface"], "hf_made_up_for_the_world"));
  writeFileSync(
    join(store, "_pipeline", "settings.json"),
    JSON.stringify({ version: 2, rentals: { ...RENTALS, baseUrl: `http://127.0.0.1:${port}/v2` } }),
  );
  return world;
}
