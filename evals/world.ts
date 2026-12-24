import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = resolve(import.meta.dirname, "..");
const WORKER_DIR = join(ROOT, "workers", "klein");
const FAKE_PROVIDER = join(ROOT, "core", "test", "rental", "fake-provider.ts");
const GPU = "NVIDIA A40";
const PRICE = { secure: 0.59, community: 0.4 };
const START_LIMIT_MS = 30_000;
const PROVIDER_KEY = "fake-key";

export type WorldOptions = { rentals?: object | undefined; refuseCreate?: { status: number; detail: string } | undefined };
export type World = {
  dir: string;
  store: string;
  run: (...args: string[]) => { code: number | null; stdout: string; stderr: string };
  core: (...args: string[]) => { code: number | null; stdout: string; stderr: string };
  behave: (behaviour: object) => void;
  provider: () => { pods: unknown[]; created: unknown[] };
  stop: () => void;
};

function script(path: string, text: string) {
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
}

async function until<Found>(find: () => Found | undefined, what: string): Promise<Found> {
  for (const started = Date.now(); Date.now() - started < START_LIMIT_MS; await sleep(50)) {
    const found = find();
    if (found) return found;
  }
  throw new Error(`${what} did not start within ${START_LIMIT_MS / 1000} s`);
}

function writeTools(tools: string) {
  mkdirSync(tools, { recursive: true });
  symlinkSync(process.execPath, join(tools, "node"));
  script(join(tools, "fleet"), "exit 0");
  script(join(tools, "nvidia-smi"), 'case "$*" in *compute-apps*) ;; *) echo 8192;; esac');
  script(
    join(tools, "secret-tool"),
    `command=$1; shift; [ "$command" = store ] && shift 2
entry="${tools}/entry-$(echo "$*" | tr ' /' '--')"
case "$command" in store) cat > "$entry";; lookup) cat "$entry" 2>/dev/null || exit 1;; clear) rm -f "$entry";; esac`,
  );
}

export async function makeWorld(dir: string, { rentals, refuseCreate }: WorldOptions = {}): Promise<World> {
  if (existsSync(dir)) throw new Error(`${dir} is there already: name a new folder`);
  const home = join(dir, "home");
  const tools = join(dir, "tools");
  const bin = join(dir, "bin");
  const store = join(home, "store");
  for (const folder of [bin, join(home, ".config", "thurcast")]) mkdirSync(folder, { recursive: true });
  writeTools(tools);

  const providerLog = join(dir, "provider.log");
  const jobs = join(store, "_pipeline", "jobs");
  const services = [
    "ip link set lo up",
    `"${process.execPath}" "${FAKE_PROVIDER}" ${PROVIDER_KEY} > "${providerLog}" 2>&1 &`,
    `"${WORKER_DIR}/.venv/bin/python" "${WORKER_DIR}/worker.py" --jobs-dir "${jobs}" --model stand-in > "${dir}/worker.log" 2>&1 &`,
    "wait",
  ].join("\n");
  const log = openSync(join(dir, "services.log"), "a");
  const holder = spawn("unshare", ["-Urn", "sh", "-c", services], { detached: true, stdio: ["ignore", log, log] });
  holder.unref();
  const pid = holder.pid as number;
  const stop = () => {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {}
  };
  try {
    const { port } = await until(() => {
      const said = existsSync(providerLog) ? readFileSync(providerLog, "utf8") : "";
      return said.includes("\n") ? (JSON.parse(said.split("\n")[0] as string) as { port: number }) : undefined;
    }, "the fake provider");
    await until(
      () => (readFileSync(join(dir, "worker.log"), "utf8").includes("listening on") ? true : undefined),
      "the stand-in worker",
    );

    const inside = `exec nsenter --preserve-credentials --user --net --target ${pid} env -i HOME="${home}" PATH="${tools}:/usr/bin:/bin" RUNPOD_API_KEY=${PROVIDER_KEY} THURCAST_COMMIT=world`;
    script(join(bin, "thurcast"), `${inside} "${ROOT}/.venv/bin/thurcast" "$@"`);
    script(join(bin, "thurcast-core"), `${inside} THURCAST_STORE="${store}" node "${ROOT}/core/src/cli.ts" "$@"`);
    const call = (program: string, args: string[], input?: string) => {
      const done = spawnSync(program, args, { encoding: "utf8", timeout: 120_000, ...(input ? { input } : {}) });
      return { code: done.status, stdout: done.stdout, stderr: done.stderr };
    };
    const ask = (path: string, body?: object) =>
      call("nsenter", [
        ...["--preserve-credentials", "--user", "--net", "--target", String(pid)],
        ...["curl", "-sf", `http://127.0.0.1:${port}${path}`, ...(body ? ["-d", JSON.stringify(body)] : [])],
      ]).stdout;
    const behave = (behaviour: object) => void ask("/_fake/behaviour", behaviour);
    behave({ prices: { [GPU]: PRICE }, ...(refuseCreate ? { refuse_create: refuseCreate } : {}) });
    const made = call(join(bin, "thurcast"), [
      ...["project", "create", "orchard", "--name", "Orchard"],
      ...["--profile", "generic", "--store", store],
    ]);
    if (made.code !== 0) throw new Error(`the project was not created: ${made.stderr}`);
    call(join(bin, "thurcast-core"), ["secret", "save", "huggingface"], "hf_made_up_for_the_world");
    writeFileSync(
      join(store, "_pipeline", "settings.json"),
      JSON.stringify({
        version: 2,
        rentals: { enabled: true, ceiling: 5, baseUrl: `http://127.0.0.1:${port}/v2`, pollMs: 50, ...rentals },
      }),
    );
    return {
      dir,
      store,
      run: (...args) => call(join(bin, "thurcast"), args),
      core: (...args) => call(join(bin, "thurcast-core"), args),
      behave,
      provider: () => JSON.parse(ask("/_fake/state")),
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}
