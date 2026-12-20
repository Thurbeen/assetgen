import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { envVar } from "../../core/src/compat.ts";
import { writeJsonAtomic } from "../../core/src/runner/files.ts";
import { initStore, MARKER } from "../../core/src/runner/queue.ts";
import { Refused } from "./review.ts";

export const STEPS = ["fleet", "harness", "project", "done"] as const;
type Step = (typeof STEPS)[number];
export type Progress = { step: Step; skipped: Step[] };

const FLEET_INSTALL = {
  command:
    "curl -fsSL https://raw.githubusercontent.com/Thurbeen/thurbox/main/scripts/install.sh | sh -s -- --fleet-only",
  docs: "https://thurbox.thurbeen.eu/docs/fleet-install.html",
  afterwards: "fleet init",
};

const HARNESSES = [
  { id: "claude", name: "Claude Code", status: ["auth", "status", "--json"], login: "claude auth login" },
  { id: "codex", name: "Codex", status: ["login", "status"], login: "codex login" },
];

const INSTALL_PLACES = [".local/bin", ".local/lib/thurbox/current/bin", ".cargo/bin", ".npm-global/bin"];
const COMMAND_TIMEOUT_MS = 15_000;
const BUNDLED_PROFILES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "assetsmith", "profiles");
const PROJECT_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_NAME_LENGTH = 80;

const homeOf = (env: NodeJS.ProcessEnv) => env.HOME || homedir();
const expandHome = (path: string, env: NodeJS.ProcessEnv) =>
  path.startsWith("~/") ? join(homeOf(env), path.slice(2)) : path;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findProgram(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const onPath = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const usual = INSTALL_PLACES.map((place) => join(homeOf(env), place));
  return [...onPath, ...usual].map((folder) => join(folder, name)).find(executable);
}

function run(program: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  return new Promise((done) => {
    execFile(program, args, { env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 << 20 }, (error, stdout) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      done({ code, stdout: String(stdout) });
    });
  });
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

async function detectFleet(env: NodeJS.ProcessEnv) {
  const path = findProgram("fleet", env);
  if (!path) return { found: false, install: FLEET_INSTALL };
  const [version, doctor] = await Promise.all([run(path, ["--version"], env), run(path, ["doctor"], env)]);
  const notOk = doctor.stdout
    .split("\n")
    .filter((line) => /^(warn|fail)\b/.test(line))
    .map((line) => line.replace(/\s+/g, " ").trim());
  return {
    found: true,
    path,
    version: firstLine(version.stdout),
    doctor: { ok: doctor.code === 0, problems: notOk },
    install: FLEET_INSTALL,
  };
}

async function detectHarness(harness: (typeof HARNESSES)[number], env: NodeJS.ProcessEnv) {
  const base = { id: harness.id, name: harness.name, login: harness.login };
  const path = findProgram(harness.id, env);
  if (!path) return { ...base, found: false };
  const [version, status] = await Promise.all([run(path, ["--version"], env), run(path, harness.status, env)]);
  return { ...base, found: true, path, version: firstLine(version.stdout), signedIn: status.code === 0 };
}

const profilesFolder = (env: NodeJS.ProcessEnv) =>
  envVar(env, "PROFILES") || join(env.XDG_CONFIG_HOME || join(homeOf(env), ".config"), "assetsmith", "profiles");

function profileNames(env: NodeJS.ProcessEnv): string[] {
  const names = [BUNDLED_PROFILES, profilesFolder(env)].flatMap((folder) =>
    existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(".toml")) : [],
  );
  return [...new Set(names.map((file) => basename(file, ".toml")))].sort();
}

type RawProject = { id?: unknown; store?: unknown; bulk?: unknown } | null;
type RawConfig = { projects?: RawProject[]; bulk_root?: unknown; store?: unknown; [key: string]: unknown };

function readConfig(file: string): RawConfig | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as RawConfig;
}

const progressFile = (configFile: string) => join(dirname(configFile), "onboarding.json");

function readProgress(configFile: string): Progress {
  const file = progressFile(configFile);
  if (!existsSync(file)) return { step: "fleet", skipped: [] };
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Progress>;
  return {
    step: STEPS.includes(raw.step as Step) ? (raw.step as Step) : "fleet",
    skipped: Array.isArray(raw.skipped) ? raw.skipped.filter((step) => STEPS.includes(step)) : [],
  };
}

export function saveProgress(configFile: string, body: unknown): Progress {
  const { step, skipped } = (body ?? {}) as { step?: unknown; skipped?: unknown };
  if (!STEPS.includes(step as Step)) throw new Refused(400, `step must be one of ${STEPS.join(", ")}`);
  if (!Array.isArray(skipped) || !skipped.every((s) => STEPS.includes(s)))
    throw new Refused(400, "skipped must list steps");
  const progress = { step: step as Step, skipped: [...new Set(skipped as Step[])] };
  mkdirSync(dirname(configFile), { recursive: true });
  writeJsonAtomic(progressFile(configFile), progress);
  return progress;
}

export async function detect(title: string, configFile: string, env: NodeJS.ProcessEnv) {
  const config = readConfig(configFile);
  const bulkRoot = typeof config?.bulk_root === "string" ? expandHome(config.bulk_root, env) : null;
  const [fleet, ...harnesses] = await Promise.all([
    detectFleet(env),
    ...HARNESSES.map((harness) => detectHarness(harness, env)),
  ]);
  return {
    title,
    configFile,
    progress: readProgress(configFile),
    fleet,
    harnesses,
    project: { profiles: profileNames(env), bulkRoot },
  };
}

export function realFolder(path: string): string {
  let existing = resolve(path);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  return join(realpathSync(existing), relative(existing, resolve(path)));
}

const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer + sep);

function storeAround(folder: string): string | undefined {
  for (let at = folder; ; at = dirname(at)) {
    if (existsSync(join(at, MARKER))) return at;
    if (dirname(at) === at) return undefined;
  }
}

function folderOf(value: unknown, what: string, env: NodeJS.ProcessEnv): string {
  if (typeof value !== "string" || !value.trim()) throw new Refused(400, `${what} needs a folder`);
  const path = expandHome(value.trim(), env);
  if (!isAbsolute(path)) throw new Refused(400, `${what} must be an absolute path or start with ~/`);
  return realFolder(path);
}

type NewProject = { id: string; name: string; profile: string; store: string; bulk?: string };

function newProject(body: unknown, env: NodeJS.ProcessEnv): NewProject {
  const raw = (body ?? {}) as Record<string, unknown>;
  const { id, name, profile } = raw;
  if (typeof id !== "string" || !PROJECT_ID.test(id))
    throw new Refused(400, "the id needs lower-case letters, digits and dashes, starting with a letter or digit");
  if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME_LENGTH)
    throw new Refused(400, `the name needs 1 to ${MAX_NAME_LENGTH} characters`);
  if (typeof profile !== "string" || !profileNames(env).includes(profile))
    throw new Refused(400, `the kind must be one of the profiles: ${profileNames(env).join(", ")}`);
  const store = folderOf(raw.store, "the synced store", env);
  const bulk = typeof raw.bulk === "string" && raw.bulk.trim() ? folderOf(raw.bulk, "the bulk folder", env) : undefined;
  return { id, name: name.trim(), profile, store, ...(bulk ? { bulk } : {}) };
}

function listedFolders(config: RawConfig | undefined, env: NodeJS.ProcessEnv) {
  const bulkRoot = typeof config?.bulk_root === "string" ? config.bulk_root : undefined;
  return (config?.projects ?? []).flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const id = String(entry.id);
    const bulk = typeof entry.bulk === "string" ? entry.bulk : bulkRoot && join(bulkRoot, id);
    return [entry.store, bulk]
      .filter((folder): folder is string => typeof folder === "string" && folder !== "")
      .map((folder) => ({ id, folder: realFolder(expandHome(folder, env)) }));
  });
}

function refuseOverlap(project: NewProject, config: RawConfig | undefined, env: NodeJS.ProcessEnv) {
  if ((config?.projects ?? []).some((entry) => entry?.id === project.id))
    throw new Refused(409, `a project with the id ${project.id} is already listed`);
  const mine = [project.store, ...(project.bulk ? [project.bulk] : [])];
  for (const { id, folder } of listedFolders(config, env))
    for (const path of mine) {
      if (within(path, folder)) throw new Refused(409, `${path} is inside a folder of the project ${id}: ${folder}`);
      if (within(folder, path)) throw new Refused(409, `${path} holds a folder of the project ${id}: ${folder}`);
    }
  for (const path of mine) {
    const around = storeAround(path);
    if (around) throw new Refused(409, `${path} is inside the store ${around}: pick a folder outside it`);
  }
  for (const path of mine)
    if (existsSync(path) && !statSync(path).isDirectory()) throw new Refused(409, `${path} is a file: pick a folder`);
  if (existsSync(project.store) && readdirSync(project.store).length > 0)
    throw new Refused(409, `${project.store} is not empty: pick an empty or new folder`);
  if (project.bulk && (within(project.bulk, project.store) || within(project.store, project.bulk)))
    throw new Refused(409, "the bulk folder and the synced store must be separate folders");
}

export function createProject(configFile: string, body: unknown, env: NodeJS.ProcessEnv, running: boolean) {
  const config = readConfig(configFile);
  const asked = newProject(body, env);
  const bulkRoot = typeof config?.bulk_root === "string" ? config.bulk_root : undefined;
  const project =
    asked.bulk || !bulkRoot ? asked : { ...asked, bulk: realFolder(expandHome(join(bulkRoot, asked.id), env)) };
  if (running && !Array.isArray(config?.projects))
    throw new Refused(
      409,
      "this dashboard runs one store from --store, ASSETSMITH_STORE or a single-store config: list its projects in a projects list by hand",
    );
  if (config && !Array.isArray(config.projects))
    throw new Refused(
      409,
      `${configFile} describes one store without a projects list: add the new project to it by hand`,
    );
  refuseOverlap(project, config, env);
  mkdirSync(project.store, { recursive: true });
  initStore(project.store);
  if (project.bulk) mkdirSync(project.bulk, { recursive: true });
  mkdirSync(dirname(configFile), { recursive: true });
  writeJsonAtomic(configFile, { ...config, projects: [...(config?.projects ?? []), project] });
  return { id: project.id, home: `/p/${project.id}/start` };
}
