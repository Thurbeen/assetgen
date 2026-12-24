import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { configRoot, DISPLAY_NAME, envVar } from "../../core/src/compat.ts";
import { useBulkRoot } from "../../core/src/bulk.ts";
import { type ProjectConfig, readProject } from "../../core/src/project/index.ts";

export type Notify = { name: string; command: string[]; intro: string };

export type Config = {
  id: string;
  name: string;
  profile?: string;
  project?: ProjectConfig;
  batchA?: string;
  batchB?: string;
  store: string;
  bulk?: string;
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
  fleet?: { command: string[]; requestLabel?: string; labels: FleetLabels; control: FleetControl; spawn: FleetSpawn };
  palette?: Palette;
  device?: { proc: string; sys: string; nvidiaSmi: string[]; sampleSeconds: number };
  steps: StepLabels;
};

export type StepLabels = { labels: Record<string, string>; gates: Record<string, string>; order: string[] };

export type Swatch = { role: string; name: string; hex: string };
export type Palette = {
  colours: Swatch[];
  accents: { name: string; hex: string }[];
  assign?: "crc32";
  proposals?: string;
  notify: Notify[];
};

type Raw = {
  id?: string;
  name?: string;
  profile?: string;
  project_config?: string;
  batch_a?: string;
  batch_b?: string;
  store?: string;
  bulk?: string;
  title?: string;
  kinds?: Record<string, string>;
  progress?: Record<string, string>;
  qa?: Record<string, string>;
  review?: {
    decisions?: string;
    views?: Record<string, string[]>;
    notify?: { name: string; command: string[]; intro?: string }[];
  };
  fleet?: {
    command?: string[];
    request_label?: string;
    labels?: Record<string, string>;
    orchestration?: boolean;
    terminal_view?: boolean;
    terminal_input?: boolean;
    templates?: Record<string, string>;
    access?: { secret_file?: string; tailnet_logins?: string[] };
    audit?: string;
    actions_per_minute?: number;
    spawn?: { harness?: string; workspace?: string[] };
  };
  device?: { proc?: string; sys?: string; nvidia_smi?: string[]; sample_seconds?: number };
  steps?: { labels?: Record<string, string>; gates?: Record<string, string>; order?: string[] };
  palette?: {
    colours?: Swatch[];
    accents?: { name: string; hex: string }[];
    assign?: string;
    proposals?: string;
    notify?: { name: string; command: string[]; intro?: string }[];
  };
};

const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

export type FleetControl = {
  orchestration: boolean;
  terminal: boolean;
  terminalInput: boolean;
  templates: Record<string, string>;
  secretFile?: string;
  appToken?: string;
  logins: string[];
  audit?: string;
  actionsPerMinute: number;
};

export type FleetSpawn = { harness?: string; workspace: string[] };

const texts = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];

const fleetSpawn = (spawn: NonNullable<Raw["fleet"]>["spawn"]): FleetSpawn => ({
  harness: typeof spawn?.harness === "string" && spawn.harness ? spawn.harness : undefined,
  workspace: texts(spawn?.workspace),
});

export type FleetLabels = { project: string; role: string; step?: string; asset?: string; run?: string };

export const DEFAULT_FLEET_LABELS = { project: "thurcast.dev/project", role: "thurcast.dev/role" };

const DEFAULT_ACTIONS_PER_MINUTE = 20;

function fleetControl(fleet: NonNullable<Raw["fleet"]>): FleetControl {
  const path = (value: unknown) => (typeof value === "string" && value ? expandHome(value) : undefined);
  const logins = fleet.access?.tailnet_logins;
  return {
    orchestration: fleet.orchestration === true,
    terminal: fleet.terminal_view === true,
    terminalInput: fleet.terminal_input === true,
    templates: Object.fromEntries(
      Object.entries(textMap(fleet.templates)).map(([name, file]) => [name, expandHome(file)]),
    ),
    secretFile: path(fleet.access?.secret_file),
    appToken: envVar(process.env, "APP_TOKEN"),
    logins: Array.isArray(logins) ? logins.filter((login) => typeof login === "string" && login) : [],
    audit: path(fleet.audit),
    actionsPerMinute:
      Number.isInteger(fleet.actions_per_minute) && (fleet.actions_per_minute as number) > 0
        ? (fleet.actions_per_minute as number)
        : DEFAULT_ACTIONS_PER_MINUTE,
  };
}

export const appOnly = (env: NodeJS.ProcessEnv): FleetControl => ({
  orchestration: false,
  terminal: false,
  terminalInput: false,
  templates: {},
  appToken: envVar(env, "APP_TOKEN"),
  logins: [],
  actionsPerMinute: DEFAULT_ACTIONS_PER_MINUTE,
});

export const controlOf = (config: Config): FleetControl => config.fleet?.control ?? appOnly(process.env);
export const letsSomeoneIn = ({ logins, secretFile, appToken }: FleetControl): boolean =>
  Boolean(logins.length || secretFile || appToken);

export type Dashboard = { title: string; projects: Config[]; configFile?: string; storeFromOutside?: boolean };

type RawDashboard = Raw & { projects?: Raw[]; bulk_root?: string };

export const DEFAULT_TITLE = DISPLAY_NAME;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]*$/;

export function configPath(flag: string | undefined): string | undefined {
  if (flag) return flag;
  const named = envVar(process.env, "DASHBOARD_CONFIG");
  if (named) return named;
  const fallback = join(configRoot(), "dashboard.json");
  return existsSync(fallback) ? fallback : undefined;
}

export function loadDashboard(path: string | undefined, storeFlag: string | undefined): Dashboard {
  const raw: RawDashboard = path ? JSON.parse(readFileSync(path, "utf8")) : {};
  const title = raw.projects ? (raw.title ?? DEFAULT_TITLE) : DEFAULT_TITLE;
  const shared = { fleet: raw.fleet, device: raw.device };
  const bulkOf = (project: Raw) =>
    project.bulk || (raw.bulk_root && project.id ? join(raw.bulk_root, project.id) : undefined);
  if (raw.projects !== undefined && !isListOfObjects(raw.projects))
    throw new Error("projects must be a list of objects");
  if (raw.projects && !raw.projects.every(hasTextIdAndStore))
    throw new Error("every project needs an id and store as text");
  if (raw.projects && storeFlag)
    throw new Error("--store names the store of a single-store config: this config lists projects");
  const projects = raw.projects
    ? raw.projects.map((project) => loadProject({ ...shared, ...project, bulk: bulkOf(project) }))
    : [
        loadProject({
          ...raw,
          id: "default",
          name: raw.title,
          bulk: raw.bulk || raw.bulk_root,
          store: storeFlag || envVar(process.env, "STORE") || raw.store,
        }),
      ];
  if (!projects.length) throw new Error("the config lists no project");
  const ids = new Set<string>();
  for (const { id } of projects) {
    if (!PROJECT_ID.test(id))
      throw new Error(`project id ${JSON.stringify(id)} must be lower-case letters, digits and dashes`);
    if (ids.has(id)) throw new Error(`project id ${id} is listed twice`);
    ids.add(id);
  }
  const storeFromOutside = !raw.projects && Boolean(storeFlag || envVar(process.env, "STORE"));
  return { title, projects, ...(path ? { configFile: path } : {}), ...(storeFromOutside ? { storeFromOutside } : {}) };
}

const textMap = (value: unknown): Record<string, string> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )
    : {};
const isListOfObjects = (value: unknown): value is Raw[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry));
const hasTextIdAndStore = (project: Raw) =>
  typeof project.id === "string" && typeof project.store === "string" && project.store !== "";

const profilesFolder = () => envVar(process.env, "PROFILES") || join(configRoot(), "profiles");

const inProfiles = (value: string) => {
  const path = expandHome(value);
  return isAbsolute(path) ? path : join(profilesFolder(), path);
};

const ICON_OF_BODY = { humanoid: "character", creature: "creature", rider: "character", object: "prop" } as const;

const iconsOf = (project: ProjectConfig): Record<string, string> =>
  Object.fromEntries(Object.entries(project.kinds).map(([kind, { body }]) => [kind, ICON_OF_BODY[body]]));

function loadProject(raw: Raw): Config {
  const storeValue = raw.store;
  if (typeof storeValue !== "string" || !storeValue)
    throw new Error(`the dashboard needs a store as text: --store, THURCAST_STORE or "store" in the config`);
  const store = expandHome(storeValue);
  const bulk = raw.bulk ? expandHome(raw.bulk) : undefined;
  useBulkRoot(store, bulk);
  const under = (value?: string) => {
    if (!value) return undefined;
    const path = expandHome(value);
    return isAbsolute(path) ? path : join(store, path);
  };
  const progress = raw.progress ?? {};
  const qa = raw.qa ?? {};
  const project = raw.project_config ? readProject(inProfiles(raw.project_config)) : undefined;
  const steps = raw.steps ?? project?.steps;
  return {
    id: raw.id ?? "",
    name: raw.name ?? raw.id ?? DEFAULT_TITLE,
    ...(raw.profile ? { profile: raw.profile } : {}),
    ...(project ? { project } : {}),
    ...(raw.batch_a ? { batchA: inProfiles(raw.batch_a) } : {}),
    ...(raw.batch_b ? { batchB: inProfiles(raw.batch_b) } : {}),
    store,
    ...(bulk ? { bulk } : {}),
    kinds: { ...(project ? iconsOf(project) : {}), ...raw.kinds },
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
      ? {
          command: raw.fleet.command,
          requestLabel: raw.fleet.request_label,
          labels: { ...DEFAULT_FLEET_LABELS, ...textMap(raw.fleet.labels) },
          control: fleetControl(raw.fleet),
          spawn: fleetSpawn(raw.fleet.spawn),
        }
      : undefined,
    steps: {
      labels: textMap(steps?.labels),
      gates: textMap(steps?.gates),
      order: Array.isArray(steps?.order) ? steps.order.filter((stage) => typeof stage === "string") : [],
    },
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
