import { legacyName } from "../../core/src/compat.ts";
import { Refused } from "./review.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Config } from "./config.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import { agentCapOf, readSettings } from "../../core/src/rental/settings.ts";

const run = promisify(execFile);
const FLEET_TIMEOUT_MS = 15_000;

type Condition = { type?: string; status?: string };
type Declared = {
  kind?: string;
  id?: string;
  url?: string;
  name?: string;
  text?: string;
  title?: string;
  severity?: string;
  revision?: number;
};
type Task = {
  metadata: { name: string; labels?: Record<string, string> };
  status?: {
    phase?: string;
    agentState?: string;
    sessionState?: string;
    declared?: Declared[];
    answered?: Record<string, unknown>;
    conditions?: Condition[];
    result?: { generation?: number; outcome?: string; summary?: string };
  };
};

async function list<T>(command: string[], kind: string): Promise<T[]> {
  try {
    const { stdout } = await run(command[0], [...command.slice(1), "list", kind, "--json"], {
      timeout: FLEET_TIMEOUT_MS,
      maxBuffer: 64 << 20,
    });
    return JSON.parse(stdout) as T[];
  } catch {
    return [];
  }
}

const holds = (conditions: Condition[] | undefined, type: string) =>
  (conditions ?? []).some((c) => c.type === type && c.status === "True");

const STEP_KINDS = new Set(["Artifact", "Decision", "Ruling", "Draft"]);

function latestStep(declared: Declared[]): string {
  const last = declared.findLast((d) => d.kind && STEP_KINDS.has(d.kind));
  const name = last?.title || last?.text || last?.id;
  if (!last || !name) return "";
  const revision = last.revision ? ` r${last.revision}` : "";
  return `${last.kind}: ${name}${revision}`;
}

const labelOf = (task: Task, key: string) => task.metadata.labels?.[key] ?? task.metadata.labels?.[legacyName(key)];

export function agentAccess(config: Config) {
  try {
    return accessOf(config);
  } catch (error) {
    console.error(`what an agent may do could not be read: ${error}`);
    return undefined;
  }
}

function accessOf(config: Config) {
  const { stages } = pipelineOf(config.store, config.project).pipeline;
  return {
    agentCap: agentCapOf(config.store),
    rentals: readSettings(config.store).rentals?.enabled === true,
    agentGates: stages.filter((s) => s.kind === "gate" && s.decides === "agent").map((s) => s.label),
    stages: stages.map((s) => ({ id: s.id, label: s.label })),
  };
}

export async function fleetTasks(config: Config) {
  if (!config.fleet) return { configured: false, tasks: [], others: [] };
  const [tasks, changes] = await Promise.all([
    list<Task>(config.fleet.command, "task"),
    list<{ metadata: { name: string }; status?: { conditions?: Condition[] } }>(config.fleet.command, "changerequest"),
  ]);
  const open = new Set(changes.filter((c) => !holds(c.status?.conditions, "Settled")).map((c) => c.metadata.name));
  const { requestLabel, labels } = config.fleet;
  const describe = (task: Task) => {
    const status = task.status ?? {};
    const declared = status.declared ?? [];
    const answered = status.answered ?? {};
    const label = (key: string | undefined) => (key ? (labelOf(task, key) ?? "") : "");
    const labelList = (key: string | undefined) =>
      label(key)
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    return {
      name: task.metadata.name,
      phase: status.phase ?? "",
      agentState: status.agentState ?? "",
      sessionState: status.sessionState ?? "",
      request: label(requestLabel),
      role: label(labels.role),
      step: label(labels.step) || latestStep(declared),
      assets: labelList(labels.asset),
      runs: labelList(labels.run),
      questions: declared
        .filter((d) => d.kind === "Question" && d.id && !(d.id in answered))
        .map((d) => ({ id: d.id as string, text: d.text ?? "" })),
      findings: declared
        .filter((d) => d.kind === "Finding" && d.id)
        .map((d) => ({ id: d.id as string, title: d.title ?? "", severity: d.severity ?? "" })),
      paused: holds(status.conditions, "Paused"),
      needsAttention: holds(status.conditions, "NeedsAttention"),
      result: status.result
        ? {
            outcome: status.result.outcome ?? "",
            generation: status.result.generation ?? 0,
            summary: status.result.summary ?? "",
          }
        : undefined,
      changes: declared.filter((d) => d.kind === "ChangeRequest" && d.name && open.has(d.name)).map((d) => d.url ?? ""),
    };
  };
  return {
    configured: true,
    tasks: tasks.filter((task) => labelOf(task, labels.project) === config.id).map(describe),
    others: tasks.filter((task) => !labelOf(task, labels.project)).map(describe),
  };
}

export async function agentTaskKind(config: Config, name: string) {
  const { tasks, others } = await fleetTasks(config);
  if (tasks.some((task) => task.name === name)) return "project";
  return others.some((task) => task.name === name) ? "other" : undefined;
}

export async function assertProjectTask(config: Config, name: string) {
  if ((await agentTaskKind(config, name)) !== "project")
    throw new Refused(404, `${name} is not one of this project's Tasks`);
}
