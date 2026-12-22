import { existsSync, readFileSync, statfsSync } from "node:fs";
import { listAssets } from "../../core/src/store.ts";
import {
  clearRentalKeyAsync,
  type KeychainLookup,
  lookupRentalKeyAsync,
  storeRentalKeyAsync,
} from "../../core/src/rental/keychain.ts";
import { runpod } from "../../core/src/rental/runpod.ts";
import { RUNPOD_BASE_URL, readSettings, setRentalsEnabled } from "../../core/src/rental/settings.ts";
import type { Config, Dashboard, FleetControl } from "./config.ts";
import { audit, identityOf, throttle } from "./orchestrate.ts";
import { newestPicture, Refused } from "./review.ts";
import { rentalAction, setStoreCeiling } from "./rental.ts";
import { changeRoot, ID_HINT, PLACEHOLDER_ID, type RawConfig, rootsCheck, switchFleet } from "./roots.ts";

const MAX_KEY_LENGTH = 512;
const STATUS_TIMEOUT_MS = 2000;

let known: "stored" | "absent" | undefined;
let keyChanges = 0;

const keyChanged = (now: "stored" | "absent") => {
  keyChanges += 1;
  known = now;
};

const nameOf = (status: KeychainLookup["status"]) => (status === "found" ? "stored" : status);

async function keychainStatus(env: NodeJS.ProcessEnv) {
  const changesBefore = keyChanges;
  const refreshed = lookupRentalKeyAsync(env, STATUS_TIMEOUT_MS).then(({ status }) => {
    const name = nameOf(status);
    if ((name === "stored" || name === "absent") && keyChanges === changesBefore) known = name;
    return name;
  });
  return known ?? (await refreshed);
}

const PICTURES_PER_PROJECT = 3;
const ASSETS_LOOKED_AT = 24;

function picturesOf(project: Config, assets: string[]): string[] {
  const pictures: string[] = [];
  for (const asset of assets.slice(0, ASSETS_LOOKED_AT)) {
    const picture = newestPicture(project, asset);
    if (picture) pictures.push(picture);
    if (pictures.length === PICTURES_PER_PROJECT) break;
  }
  return pictures;
}

const freeBytesOf = (path: string) => {
  const stats = statfsSync(path);
  return stats.bavail * stats.bsize;
};

function root(project: Config, listsProjects: boolean) {
  const exists = existsSync(project.store);
  const assets = exists ? listAssets(project.store) : [];
  const bulkExists = project.bulk !== undefined && existsSync(project.bulk);
  return {
    id: project.id,
    title: project.name,
    profile: project.profile ?? null,
    store: project.store,
    exists,
    ...(exists ? { freeBytes: freeBytesOf(project.store) } : {}),
    assets: assets.length,
    pictures: picturesOf(project, assets),
    bulk: project.bulk ?? null,
    bulkExists,
    ...(bulkExists ? { bulkFreeBytes: freeBytesOf(project.bulk as string) } : {}),
    ...(listsProjects && project.id === PLACEHOLDER_ID ? { idHint: ID_HINT } : {}),
  };
}

function rawConfig(dashboard: Dashboard): RawConfig {
  if (!dashboard.configFile || !existsSync(dashboard.configFile)) return {};
  try {
    return JSON.parse(readFileSync(dashboard.configFile, "utf8"));
  } catch {
    return {};
  }
}

export async function settingsState(dashboard: Dashboard, config: Config, env: NodeJS.ProcessEnv) {
  const settings = existsSync(config.store) ? readSettings(config.store) : { version: 2 as const };
  const control = config.fleet?.control;
  const keychain = await keychainStatus(env);
  const raw = rawConfig(dashboard);
  const canWriteConfig =
    control !== undefined &&
    identityOf(control) !== "none" &&
    dashboard.configFile !== undefined &&
    !dashboard.storeFromOutside;
  return {
    configFile: dashboard.configFile ?? null,
    roots: dashboard.projects.map((project) => root(project, Array.isArray(raw.projects))),
    bulkRoot: typeof raw.bulk_root === "string" && raw.bulk_root ? raw.bulk_root : null,
    canChangeRoots: canWriteConfig,
    access: {
      configured: control !== undefined,
      orchestration: control?.orchestration ?? false,
      terminal_view: control?.terminal ?? false,
      terminal_input: control?.terminalInput ?? false,
      templates: Object.keys(control?.templates ?? {}),
      logins: control?.logins.length ?? 0,
      secret: control?.secretFile !== undefined,
      audit: control?.audit ?? null,
      actionsPerMinute: control?.actionsPerMinute ?? null,
      agentCap: settings.rentals?.agentCap ?? 0,
      canSwitch: canWriteConfig,
    },
    rental: {
      provider: "RunPod",
      keychain,
      enabled: settings.rentals?.enabled === true,
      ceiling: settings.rentals?.ceiling ?? null,
      canAct: control !== undefined && identityOf(control) !== "none",
    },
  };
}

function newKey(body: unknown): string {
  const key = (body as { key?: unknown } | null)?.key;
  if (typeof key !== "string" || !key.trim() || key.length > MAX_KEY_LENGTH || /[\0\r\n]/.test(key))
    throw new Refused(400, `key must be one line of text up to ${MAX_KEY_LENGTH} characters`);
  return key.trim();
}

function storeExists(config: Config) {
  if (!existsSync(config.store)) throw new Refused(409, `the store ${config.store} does not exist`);
}

async function listPods(config: Config, env: NodeJS.ProcessEnv) {
  const found = await lookupRentalKeyAsync(env);
  if (found.status !== "found") throw new Refused(409, "no key is stored in the keychain: save one first");
  const apiKey = found.key;
  const baseUrl =
    (existsSync(config.store) ? readSettings(config.store).rentals?.baseUrl : undefined) ?? RUNPOD_BASE_URL;
  try {
    const pods = await runpod({ baseUrl, apiKey }).listInstances();
    return { ok: true, message: `RunPod accepted the key and lists ${pods.length} pods` };
  } catch (error) {
    throw new Refused(502, `RunPod refused the test: ${(error as Error).message}`);
  }
}

function switchRentals(config: Config, enabled: boolean) {
  storeExists(config);
  setRentalsEnabled(config.store, enabled);
  return { ok: true, enabled };
}

export async function settingsAction(
  dashboard: Dashboard,
  config: Config,
  control: FleetControl | undefined,
  who: string,
  action: string,
  body: unknown,
  env: NodeJS.ProcessEnv,
  agentTask?: string,
) {
  if (control) throttle(control.actionsPerMinute);
  const record = (name: string, code: number) => control && audit(control, who, name, [], code);
  const done = async (name: string, run: () => unknown) => {
    try {
      const result = await run();
      record(name, 0);
      return result;
    } catch (error) {
      record(name, 1);
      throw error;
    }
  };
  if (action === "rental-key")
    return done("rental-key", async () => {
      const key = newKey(body);
      try {
        await storeRentalKeyAsync(key, env);
        keyChanged("stored");
      } catch {
        throw new Refused(502, "secret-tool could not store the key");
      }
      return { ok: true };
    });
  if (action === "rental-key/remove")
    return done("rental-key-remove", async () => {
      try {
        await clearRentalKeyAsync(env);
        keyChanged("absent");
      } catch {
        throw new Refused(502, "secret-tool could not clear the key");
      }
      return { ok: true };
    });
  if (action === "rentals" && typeof body === "object" && body !== null && "ceiling" in body) {
    if ("enabled" in body) throw new Refused(400, "send enabled or ceiling, not both");
    if (agentTask !== undefined)
      throw new Refused(403, `only a person sets the rental ceiling, on the GPU rental page; refused for ${agentTask}`);
    return done("rentals-ceiling", () => setStoreCeiling(config, body));
  }
  if (action === "rentals") {
    const enabled = (body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== "boolean") throw new Refused(400, "enabled must be true or false");
    if (enabled && agentTask !== undefined)
      throw new Refused(403, `only a person turns renting on, on the GPU rental page; refused for ${agentTask}`);
    return done("rentals", () => switchRentals(config, enabled));
  }
  if (action === "roots") {
    if ((body as { check?: unknown } | null)?.check === true)
      return done("roots-check", () => rootsCheck(dashboard, config, body).report);
    return done("roots", () => changeRoot(dashboard, config, body, env));
  }
  if (action === "fleet") {
    if (agentTask !== undefined)
      throw new Refused(
        403,
        `only a person changes what agents may do, on the Agents and access page; refused for ${agentTask}`,
      );
    return done("fleet", () => switchFleet(dashboard, body, env));
  }
  if (action === "rental-test") return done("rental-test", () => listPods(config, env));
  if (action.startsWith("rental/"))
    return done(`rental-${action.split("/").at(-1)}`, () =>
      rentalAction(config, action.slice("rental/".length), body, env),
    );
  throw new Refused(404, "no such action");
}
