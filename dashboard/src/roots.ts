import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { writeJsonAtomic } from "../../core/src/runner/files.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { type Config, type Dashboard, loadDashboard } from "./config.ts";
import { realFolder } from "./onboarding.ts";
import { Refused } from "./review.ts";

export const PLACEHOLDER_ID = "default";
export const ID_HINT = `Set a real project id: bulk outputs land in <bulk root>/<project id>/, so every project with the id ${PLACEHOLDER_ID} shares one folder`;

type RawProject = { id?: string; store?: string; bulk?: string; fleet?: Record<string, unknown> };
export type RawConfig = RawProject & {
  bulk_root?: string;
  projects?: RawProject[];
  fleet?: Record<string, unknown>;
};

export const FLEET_SWITCHES = ["orchestration", "terminal_view", "terminal_input"] as const;
type FleetSwitch = (typeof FLEET_SWITCHES)[number];

type Change = { store: string } | { bulk: string } | { bulkRoot: string };
type Layout = { id: string; store: string; bulk?: string; changed: boolean };

const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

function nearestExisting(path: string): string {
  let folder = path;
  while (!existsSync(folder)) folder = dirname(folder);
  return folder;
}

const within = (path: string, folder: string) => {
  const [inner, outer] = [realFolder(path), realFolder(folder)];
  return inner === outer || inner.startsWith(`${outer}${sep}`);
};

function entriesIn(path: string | undefined): number {
  if (!path || !existsSync(path) || !statSync(path).isDirectory()) return 0;
  try {
    return readdirSync(path).length;
  } catch (error) {
    throw new Refused(409, `${path} cannot be read: ${(error as NodeJS.ErrnoException).code}`);
  }
}

const freeBytesAt = (path: string) => {
  const stats = statfsSync(nearestExisting(path));
  return stats.bavail * stats.bsize;
};

function readRaw(file: string): RawConfig {
  return JSON.parse(readFileSync(file, "utf8")) as RawConfig;
}

function newPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Refused(400, "give the folder as an absolute path");
  const path = expandHome(value.trim());
  if (!isAbsolute(path) || /[\0\r\n]/.test(path)) throw new Refused(400, "give the folder as an absolute path");
  return resolve(path);
}

function changeOf(body: unknown): Change {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new Refused(400, "send a JSON object naming one of store, bulk or bulkRoot");
  const input = body as Record<string, unknown>;
  const named = ["store", "bulk", "bulkRoot"].filter((key) => key in input);
  if (named.length !== 1) throw new Refused(400, "change one of store, bulk or bulkRoot at a time");
  const key = named[0] as "store" | "bulk" | "bulkRoot";
  return { [key]: newPath(input[key]) } as Change;
}

const entryOf = (raw: RawConfig, id: string): RawProject | undefined =>
  raw.projects ? raw.projects.find((project) => project.id === id) : raw;

function layoutAfter(dashboard: Dashboard, raw: RawConfig, config: Config, change: Change): Layout[] {
  return dashboard.projects.map((project) => {
    const entry = entryOf(raw, project.id);
    const own = project.id === config.id;
    if ("store" in change && own) return { id: project.id, store: change.store, bulk: project.bulk, changed: true };
    if ("bulk" in change && own) return { id: project.id, store: project.store, bulk: change.bulk, changed: true };
    if ("bulkRoot" in change && !entry?.bulk) {
      const bulk = raw.projects ? join(change.bulkRoot, project.id) : change.bulkRoot;
      return { id: project.id, store: project.store, bulk, changed: true };
    }
    return { id: project.id, store: project.store, bulk: project.bulk, changed: false };
  });
}

type Folder = { id: string; kind: "store" | "bulk"; path: string; changed: boolean };

const nameOf = (folder: Folder) =>
  folder.kind === "store" ? `the synced store of ${folder.id}` : `the bulk folder of ${folder.id}`;

function overlaps(layout: Layout[], changedKind: Folder["kind"]): string[] {
  const folders: Folder[] = layout.flatMap((project) => [
    { id: project.id, kind: "store", path: project.store, changed: project.changed && changedKind === "store" },
    ...(project.bulk
      ? [
          {
            id: project.id,
            kind: "bulk" as const,
            path: project.bulk,
            changed: project.changed && changedKind === "bulk",
          },
        ]
      : []),
  ]);
  const problems: string[] = [];
  for (const moved of folders.filter((folder) => folder.changed))
    for (const other of folders) {
      if (other === moved || (moved.kind === "bulk" && other.kind === "bulk")) continue;
      if (moved.kind === "store" && other.kind === "store" && other.id === moved.id) continue;
      if (within(moved.path, other.path)) problems.push(`${moved.path}, ${nameOf(moved)}, is inside ${nameOf(other)}`);
      else if (within(other.path, moved.path)) problems.push(`${moved.path}, ${nameOf(moved)}, holds ${nameOf(other)}`);
    }
  return problems;
}

function usable(path: string): string[] {
  const existing = nearestExisting(path);
  if (!statSync(existing).isDirectory())
    return [existing === path ? `${path} is not a folder` : `${existing} is not a folder, so ${path} cannot be made`];
  try {
    accessSync(existing, constants.W_OK);
    return [];
  } catch {
    return [`${path} cannot be written`];
  }
}

function inProgress(store: string): boolean {
  if (!existsSync(store)) return false;
  return (
    isHeld(runnerLockName(store)) || readQueue(store).some(({ state }) => state === "running" || state === "waiting")
  );
}

function oldPath(raw: RawConfig, config: Config, change: Change): string | undefined {
  if ("store" in change) return config.store;
  if ("bulk" in change) return config.bulk;
  return raw.bulk_root ? expandHome(raw.bulk_root) : undefined;
}

export function rootsCheck(dashboard: Dashboard, config: Config, body: unknown) {
  if (!dashboard.configFile) throw new Refused(409, "there is no config file to write: start the dashboard with one");
  const raw = readRaw(dashboard.configFile);
  if (!entryOf(raw, config.id)) throw new Refused(409, `the config file does not list ${config.id}`);
  const change = changeOf(body);
  const target = Object.values(change)[0] as string;
  if (dashboard.storeFromOutside)
    throw new Refused(409, "this store comes from --store or THURCAST_STORE, not from the config file");
  const layout = layoutAfter(dashboard, raw, config, change);
  const storeNow = (id: string) => dashboard.projects.find((project) => project.id === id)?.store ?? "";
  const busy = layout.filter(
    (project) => project.changed && (inProgress(project.store) || inProgress(storeNow(project.id))),
  );
  const problems = [
    ...usable(target),
    ...overlaps(layout, "store" in change ? "store" : "bulk"),
    ...busy.map(({ id }) => `a run or a batch of ${id} is in progress: change the folder once it ends`),
  ];
  const old = oldPath(raw, config, change);
  const found = { old: entriesIn(old), new: entriesIn(target) };
  return {
    raw,
    change,
    target,
    report: {
      ok: problems.length === 0,
      problems,
      freeBytes: freeBytesAt(target),
      old: { path: old ?? null, entries: found.old },
      new: { path: target, exists: existsSync(target), entries: found.new },
      needsConfirm: found.new === 0 && found.old > 0,
    },
  };
}

function backup(configFile: string, env: NodeJS.ProcessEnv) {
  const stateHome = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  const folder = join(stateHome, basename(dirname(configFile)), "config-backups");
  mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  copyFileSync(configFile, join(folder, `${basename(configFile, ".json")}-${stamp}.json`));
}

function edited(raw: RawConfig, id: string, change: Change): RawConfig {
  if ("bulkRoot" in change) return { ...raw, bulk_root: change.bulkRoot };
  const field = "store" in change ? { store: change.store } : { bulk: change.bulk };
  if (!raw.projects) return { ...raw, ...field };
  return { ...raw, projects: raw.projects.map((project) => (project.id === id ? { ...project, ...field } : project)) };
}

function reload(dashboard: Dashboard, configFile: string, raw: RawConfig) {
  const storeFlag = raw.projects ? undefined : expandHome(raw.store as string);
  const fresh = loadDashboard(configFile, storeFlag);
  for (const project of dashboard.projects) {
    const loaded = fresh.projects.find(({ id }) => id === project.id);
    if (loaded) Object.assign(project, loaded);
  }
}

export function changeRoot(dashboard: Dashboard, config: Config, body: unknown, env: NodeJS.ProcessEnv) {
  const { raw, change, target, report } = rootsCheck(dashboard, config, body);
  if (!report.ok) throw new Refused(409, report.problems.join("; "));
  const confirmed = (body as { confirmEmpty?: unknown }).confirmEmpty === true;
  if (report.needsConfirm && !confirmed)
    throw new Refused(
      409,
      `${target} is empty while ${report.old.path} holds ${report.old.entries} entries: confirm that you will move the files yourself`,
      { needsConfirm: true },
    );
  const configFile = dashboard.configFile as string;
  try {
    mkdirSync(target, { recursive: true });
  } catch (error) {
    throw new Refused(409, `${target} cannot be made: ${(error as NodeJS.ErrnoException).code}`);
  }
  backup(configFile, env);
  const next = edited(raw, config.id, change);
  writeJsonAtomic(realpathSync(configFile), next);
  reload(dashboard, configFile, next);
  return report;
}

export function switchFleet(dashboard: Dashboard, body: unknown, env: NodeJS.ProcessEnv) {
  const { name, on } = (body ?? {}) as { name?: unknown; on?: unknown };
  if (!FLEET_SWITCHES.includes(name as FleetSwitch))
    throw new Refused(400, `name must be one of ${FLEET_SWITCHES.join(", ")}`);
  if (typeof on !== "boolean") throw new Refused(400, "on must be true or false");
  const configFile = dashboard.configFile;
  if (!configFile || dashboard.storeFromOutside) throw new Refused(409, "there is no dashboard config to write");
  const raw = readRaw(configFile);
  const ownFleet = raw.projects?.find((project) => project.fleet !== undefined);
  if (ownFleet)
    throw new Refused(409, `project ${ownFleet.id} keeps its own fleet block: change the switch there, in the file`);
  backup(configFile, env);
  const next = { ...raw, fleet: { ...raw.fleet, [name as FleetSwitch]: on } };
  writeJsonAtomic(realpathSync(configFile), next);
  reload(dashboard, configFile, next);
  return { ok: true, name, on };
}
