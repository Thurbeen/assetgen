import { execFile } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { legacyName, NAME } from "../../core/src/compat.ts";
import { agentCapOf, readSettings } from "../../core/src/rental/settings.ts";
import type { Config, FleetControl } from "./config.ts";
import { assertProjectTask } from "./fleet.ts";
import { Refused } from "./review.ts";

const FLEET_TIMEOUT_MS = 15_000;
const START_TTL_MS = 15 * 60_000;
const NAME_TAKEN = 5;
const MAX_TEXT = 8000;
const TASK_NAME = /^[a-z0-9][a-z0-9.-]*$/;
const DECLARED_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

type Fleet = NonNullable<Config["fleet"]>;
type Manifest = {
  kind?: string;
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: Record<string, unknown>;
};
type Template = {
  budget?: string;
  variables?: string[];
  tasks?: Manifest[];
  prepare?: (variables: Record<string, string>) => Record<string, string>;
};
type Start = { project: string; names: string[]; manifests: Manifest[]; at: number };

const starts = new Map<string, Start>();
const recent: number[] = [];

export const identityOf = (control: FleetControl) =>
  [control.appToken && "app", control.logins.length && "tailnet", control.secretFile && "secret"]
    .filter(Boolean)
    .join("-or-") || "none";

export function fleetControlSummary(config: Config) {
  const control = config.fleet?.control;
  return {
    orchestration: control?.orchestration ?? false,
    terminal: control?.terminal ?? false,
    typing: control?.terminal ? (control.terminalInput ? "config" : control.appToken ? "app" : false) : false,
    identity: control ? identityOf(control) : "none",
  };
}

function readSecret(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function sameText(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

export const mayType = (who: string, control: FleetControl) => who === "app" || control.terminalInput;

export const headerOf = (req: IncomingMessage, name: string) => req.headers[name] ?? req.headers[legacyName(name)];

export function caller(req: IncomingMessage, control: FleetControl): string | undefined {
  const login = req.headers["tailscale-user-login"];
  if (typeof login === "string" && control.logins.includes(login) && LOOPBACK.has(req.socket.remoteAddress ?? ""))
    return login;
  const given = headerOf(req, "x-thurcast-secret");
  if (control.appToken && typeof given === "string" && sameText(given, control.appToken)) return "app";
  const secret = control.secretFile ? readSecret(control.secretFile) : undefined;
  if (secret && typeof given === "string" && sameText(given, secret)) return "secret";
  return undefined;
}

export const isKnownPerson = (who: string, { logins, appToken, secretFile }: FleetControl): boolean =>
  logins.includes(who) || (who === "app" && Boolean(appToken)) || (who === "secret" && Boolean(secretFile));

export const ignoreClosedPipe = () => {};

export function runFleet(
  fleet: Fleet,
  args: string[],
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      fleet.command[0],
      [...fleet.command.slice(1), ...args],
      { timeout: FLEET_TIMEOUT_MS, maxBuffer: 16 << 20 },
      (error, stdout, stderr) =>
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }),
    );
    child.stdin?.on("error", ignoreClosedPipe);
    child.stdin?.end(stdin ?? "");
  });
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_TEXT || value.includes("\0"))
    throw new Refused(400, `${field} must be text of 1 to ${MAX_TEXT} characters`);
  return value;
};

const matching = (value: unknown, pattern: RegExp, field: string): string => {
  if (typeof value !== "string" || !pattern.test(value)) throw new Refused(400, `${field} is not a valid name`);
  return value;
};

export function throttle(limit: number) {
  const now = Date.now();
  while (recent.length && now - recent[0] > 60_000) recent.shift();
  if (recent.length >= limit) throw new Refused(429, "too many actions in the last minute");
  recent.push(now);
}

export function audit(control: FleetControl, who: string, action: string, argv: string[], code: number) {
  if (!control.audit) return;
  try {
    appendFileSync(control.audit, `${JSON.stringify({ at: new Date().toISOString(), who, action, argv, code })}\n`);
  } catch (error) {
    console.error(`the Fleet audit file could not be written: ${error}`);
  }
}

async function act(fleet: Fleet, who: string, action: string, args: string[], logged: string[], stdin?: string) {
  const { code, stdout } = await runFleet(fleet, args, stdin);
  audit(fleet.control, who, action, logged, code);
  if (code !== 0) throw new Refused(502, `fleet ${args[0]} failed with exit code ${code}`);
  return stdout;
}

const BUILT_IN: Record<string, { label: string; note: string; goal: string }> = {
  "asset-generator": {
    label: "Asset generator",
    note: "Takes the assets through the pipeline to the game model, stopping at every gate a person decides.",
    goal: "Take each asset through the pipeline from this stage on, up to the game model.",
  },
  "stage-fixer": {
    label: "Stage fixer",
    note: "Reads why a stage failed, changes its params and reruns it.",
    goal: "Read why this stage failed for each asset, change its params and rerun it.",
  },
  "qa-reviewer": {
    label: "QA reviewer",
    note: "Looks at each new output of the stage and passes QA or files a finding.",
    goal: "Look at each new output of this stage for each asset, then pass QA or file a finding.",
  },
};
const BUILT_IN_VARIABLES = ["name", "stage", "assets"];
const BUILT_IN_BUDGET = "one agent session";

const usd = (amount: number) => `$${amount.toFixed(2)}`;

const limitsOfStore = (config: Config) => ({
  cap: usd(agentCapOf(config.store)),
  rentals: readSettings(config.store).rentals?.enabled === true,
});

function builtInContext(config: Config) {
  const { labels, spawn } = config.fleet as Fleet;
  const { cap, rentals } = limitsOfStore(config);
  return [
    spawn.workspace.length
      ? `Its workspace: ${spawn.workspace.join(", ")}, with ${spawn.harness ? `the ${spawn.harness} harness` : "Fleet's default harness"}`
      : "No workspace: set fleet.spawn.workspace in the dashboard config to start a built-in agent",
    `The ${NAME} skill: how to run the pipeline, read a stage and tune it`,
    `This project: ${config.id} (${config.name}), its store ${config.store}`,
    `The ${NAME} command line, pointed at the project with --project ${config.id}`,
    `Its limits: agent cap ${cap} per machine, rentals ${rentals ? "on" : "off"}, gates a person decides stay a person's`,
    labels.step && labels.asset
      ? "Labels that link it to its stage and assets, so it shows on the Pipeline page"
      : "No stage or asset label: set fleet.labels.step and fleet.labels.asset in the dashboard config to show it on the Pipeline page",
  ];
}

const assetList = (value: string) =>
  value
    .split(",")
    .map((asset) => asset.trim())
    .filter(Boolean)
    .join(",");

const SPAWN_WORKSPACE_SETTING = "fleet.spawn.workspace";

const FLEET_REASON_MAX = 200;

const fleetReason = (stderr: string) =>
  stderr
    .split("\n")
    .find((line) => line.startsWith("error: "))
    ?.slice("error: ".length, "error: ".length + FLEET_REASON_MAX)
    .trim();

function builtInTemplate(config: Config, id: string): Template {
  const known = BUILT_IN[id];
  const { labels, spawn } = config.fleet as Fleet;
  if (!spawn.workspace.length)
    throw new Refused(400, `set ${SPAWN_WORKSPACE_SETTING} in the dashboard config to start a built-in agent`);
  const { cap } = limitsOfStore(config);
  const taskLabels: Record<string, string> = { [labels.role]: known.label };
  if (labels.step) taskLabels[labels.step] = "{{stage}}";
  if (labels.asset) taskLabels[labels.asset] = "{{assets}}";
  const brief = [
    `Use the ${NAME} skill. You are the ${known.label.toLowerCase()} of the ${NAME} project ${config.id} (${config.name}); its store is ${config.store}.`,
    `Run the ${NAME} command line with --project ${config.id}; every command prints JSON.`,
    known.goal,
    "Stage: {{stage}}. Assets: {{assets}}.",
    `Stop at every gate a person decides and ask with a Question. The agent cap is ${cap} per machine: a run you start rents no machine whose projected cost is over it, and an answer with a warning says so when you queue.`,
  ].join("\n");
  return {
    budget: BUILT_IN_BUDGET,
    variables: BUILT_IN_VARIABLES,
    prepare: (variables) => ({ ...variables, assets: assetList(variables.assets) }),
    tasks: [
      {
        apiVersion: "fleet/v1alpha1",
        kind: "Task",
        metadata: { name: "{{name}}", labels: taskLabels },
        spec: { brief, ...(spawn.harness ? { harness: spawn.harness } : {}), workspace: spawn.workspace },
      } as Manifest,
    ],
  };
}

function loadTemplate(config: Config, name: unknown): Template {
  if (typeof name === "string" && Object.hasOwn(BUILT_IN, name)) return builtInTemplate(config, name);
  const file = typeof name === "string" ? (config.fleet as Fleet).control.templates[name] : undefined;
  if (!file) throw new Refused(404, "no such template");
  return JSON.parse(readFileSync(file, "utf8")) as Template;
}

const limitsOf = (manifest: Manifest) => {
  const spec = manifest.spec ?? {};
  const field = (key: string) => (typeof spec[key] === "string" ? (spec[key] as string) : "");
  const configRef = spec.configRef as { name?: string } | string | undefined;
  return {
    name: manifest.metadata?.name ?? "",
    harness: field("harness"),
    model: field("model"),
    host: field("host"),
    pauseAfterMs: typeof spec.pauseAfterMs === "number" ? spec.pauseAfterMs : null,
    configRef: typeof configRef === "string" ? configRef : (configRef?.name ?? ""),
  };
};

export function templates(config: Config) {
  const control = (config.fleet as Fleet).control;
  const context = builtInContext(config);
  const { spawn } = config.fleet as Fleet;
  const needs = spawn.workspace.length ? {} : { needs: SPAWN_WORKSPACE_SETTING };
  return {
    templates: [
      ...Object.entries(BUILT_IN).map(([name, known]) => ({
        name,
        builtIn: true,
        label: known.label,
        note: known.note,
        context,
        ...needs,
        budget: BUILT_IN_BUDGET,
        variables: BUILT_IN_VARIABLES,
        tasks: [],
      })),
      ...Object.keys(control.templates).flatMap((name) => {
        let template: Template;
        try {
          template = loadTemplate(config, name);
        } catch (error) {
          console.error(`the Fleet template ${name} could not be read: ${error}`);
          return [];
        }
        return {
          name,
          builtIn: false,
          label: name,
          note: "",
          context: [],
          budget: template.budget ?? "",
          variables: template.variables ?? [],
          tasks: (template.tasks ?? []).map(limitsOf),
        };
      }),
    ],
  };
}

function fill(value: unknown, variables: Record<string, string>): unknown {
  if (typeof value === "string") return value.replace(/\{\{(\w+)\}\}/g, (whole, key) => variables[key] ?? whole);
  if (Array.isArray(value)) return value.map((item) => fill(item, variables));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, variables)]));
  return value;
}

const applyArgs = (manifests: Manifest[], dispatch: boolean) =>
  JSON.stringify({ items: manifests.map((m) => ({ ...m, spec: { ...m.spec, dispatch } })) });

function labelled(config: Config, manifest: Manifest): Manifest {
  const labels = { ...manifest.metadata?.labels, [(config.fleet as Fleet).labels.project]: config.id };
  return { ...manifest, metadata: { ...manifest.metadata, labels } };
}

export async function fleetAction(config: Config, who: string, action: string, body: unknown) {
  const fleet = config.fleet as Fleet;
  const input = (body ?? {}) as Record<string, unknown>;
  throttle(fleet.control.actionsPerMinute);
  if (action === "send") {
    const task = matching(input.task, TASK_NAME, "task");
    await assertProjectTask(config, task);
    const message = text(input.text, "text");
    const answers = input.answers === undefined ? [] : ["--answers", matching(input.answers, DECLARED_ID, "answers")];
    await act(fleet, who, "send", ["send", task, ...answers, "--", message], ["send", task, ...answers]);
    return { ok: true };
  }
  if (action === "pause" || action === "wake") {
    const task = matching(input.task, TASK_NAME, "task");
    await assertProjectTask(config, task);
    const args = action === "pause" ? ["pause", task] : ["attach", "--wake", "--json", task];
    await act(fleet, who, action, args, args);
    return { ok: true };
  }
  if (action === "start") {
    const template = loadTemplate(config, input.template);
    const given = (input.variables ?? {}) as Record<string, unknown>;
    const entered = Object.fromEntries(
      (template.variables ?? []).map((key) => [key, text(given[key], key).trim()]),
    ) as Record<string, string>;
    const variables = template.prepare?.(entered) ?? entered;
    for (const [key, value] of Object.entries(variables)) text(value, key);
    const manifests = (template.tasks ?? []).map((task) => labelled(config, fill(task, variables) as Manifest));
    if (!manifests.length || manifests.some((m) => m.kind !== "Task"))
      throw new Refused(400, "a template holds Tasks only");
    const names = manifests.map((m) => matching(m.metadata?.name, TASK_NAME, "Task name"));
    const made: string[] = [];
    for (const [i, manifest] of manifests.entries()) {
      const created = await runFleet(fleet, ["apply", "--create-only", "-f", "-"], applyArgs([manifest], false));
      audit(fleet.control, who, "start", ["apply", "--create-only", names[i]], created.code);
      if (created.code !== 0) {
        for (const name of made) await runFleet(fleet, ["delete", "task", name]);
        if (created.code === NAME_TAKEN) throw new Refused(409, `a Task named ${names[i]} already exists`);
        const reason = fleetReason(created.stderr);
        throw new Refused(
          502,
          reason ? `Fleet refused ${names[i]}: ${reason}` : `fleet apply failed with exit code ${created.code}`,
        );
      }
      made.push(names[i]);
    }
    const id = randomUUID();
    starts.set(id, { project: config.id, names, manifests, at: Date.now() });
    return { id, budget: template.budget ?? "", tasks: manifests.map(limitsOf) };
  }
  if (action === "dispatch" || action === "cancel") {
    const id = typeof input.id === "string" ? input.id : "";
    const start = starts.get(id);
    if (!start || start.project !== config.id || Date.now() - start.at > START_TTL_MS)
      throw new Refused(404, "no such start waiting");
    starts.delete(id);
    const names = [...start.names];
    try {
      if (action === "dispatch")
        await act(fleet, who, "dispatch", ["apply", "-f", "-"], ["apply", ...names], applyArgs(start.manifests, true));
      else
        for (const name of names) {
          await act(fleet, who, "cancel", ["delete", "task", name], ["delete", "task", name]);
          start.names = start.names.filter((left) => left !== name);
        }
    } catch (error) {
      if (start.names.length) starts.set(id, start);
      throw error;
    }
    return { ok: true, tasks: names };
  }
  throw new Refused(404, "no such action");
}

export const isTaskName = (value: string | null): value is string => value !== null && TASK_NAME.test(value);
