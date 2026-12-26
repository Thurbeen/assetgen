import { existsSync } from "node:fs";
import { NAME } from "../../core/src/compat.ts";
import { usd } from "../../core/src/estimate.ts";
import { runLines } from "../../core/src/runner/local.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { leftOutLines, type ReadyBatch, type RunCommands } from "../../core/src/ready-batches.ts";
import type { TitleOf } from "../../core/src/runner/titles.ts";
import type { RunReport } from "../../core/src/runner/runner.ts";
import type { Scope, summary } from "./api.ts";
import { commandIn } from "./scope.ts";
import type { settingsState } from "./settings.ts";

const HEADING_WIDTH = 14;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;

export const CREATE_A_PROJECT = `${NAME} project create ID --name NAME --profile PROFILE --store PATH`;

export function configProblem(path: string | undefined, hasStore: boolean, error: Error): string {
  if (!path && !hasStore) return `no project yet: create one with ${CREATE_A_PROJECT}`;
  const missing =
    path !== undefined && !existsSync(path) ? `; create a project in it with ${CREATE_A_PROJECT} --config ${path}` : "";
  return `the dashboard config cannot be read: ${error.message}${missing}`;
}

export function projectLines({ projects, project, kinds, rentals, counts }: ReturnType<typeof summary>): string {
  const here = { dashboard: { projects }, config: project };
  const states = Object.entries(counts.states).filter(([, count]) => count > 0);
  return [
    row("project", `${project.id}: ${project.name}${project.profile ? `, profile ${project.profile}` : ""}`),
    row("kinds", Object.keys(kinds).join(", ") || "none in the project config"),
    row("assets", states.map(([state, count]) => `${count} ${state.replaceAll("-", " ")}`).join(", ") || "none yet"),
    row("reviews", `${counts.review} waiting, ${counts.openFindings} open findings: ${commandIn(here, "gate list")}`),
    row("rentals", rentals ? "on" : "off"),
    ...(counts.forgottenRentals
      ? [
          row(
            "machines",
            `${counts.forgottenRentals} left up by a run that ended: ${commandIn(here, "rental watchdog")}`,
          ),
        ]
      : []),
  ].join("\n");
}

type Settings = Awaited<ReturnType<typeof settingsState>>;

export const settingsLines = ({ rental, access, configFile, roots }: Settings): string =>
  [
    row(
      "rentals",
      `${rental.enabled ? "on" : "off"}, ${rental.ceiling === null ? "no ceiling" : `ceiling ${usd(rental.ceiling)}`}, agent cap ${usd(access.agentCap)} per machine`,
    ),
    row(
      "key",
      `${rental.keychain} (${rental.provider} keychain entry); ${NAME} rental account list shows every account`,
    ),
    row("config", configFile ?? "none"),
    ...roots.map(({ id, store, exists, bulk, bulkExists }) =>
      row(
        "project",
        `${id}: store ${store}${exists ? "" : " (missing)"}, ${bulk ? `bulk ${bulk}${bulkExists ? "" : " (missing)"}` : "no bulk folder"}`,
      ),
    ),
  ].join("\n");

const UNREACHABLE = /^cannot reach the worker at (https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)/;
const IMAGE_WORKER = "klein";

export type RunAnswer = RunReport & { started?: true; fixes?: string[]; left?: ReadyBatch[] };

export const runCommandsIn = (scope: Scope, heldToTheAgentCap: boolean): RunCommands => ({
  named: (batch) => commandIn(scope, `batch run ${batch}`),
  allLocal: commandIn(scope, "batch run --all"),
  heldToTheAgentCap,
});

export function withFixes(scope: Scope, report: RunReport): RunAnswer {
  const batches = new Map(readQueue(scope.config.store).map(({ batch }) => [batch.name, batch]));
  const fixes = report.failed.flatMap(({ batch: name, stage, error }) => {
    const origin = UNREACHABLE.exec(error)?.[1];
    if (!origin) return [];
    const batch = batches.get(name);
    const worker = batch?.stages.find((definition) => definition.stage === stage)?.worker ?? "of the stage";
    const how = batch?.workers[worker]?.tool.name === IMAGE_WORKER ? ", as docs/image-worker.md says" : "";
    return [`start the worker ${worker} at ${origin}${how}, then: ${commandIn(scope, `batch run ${name}`)}`];
  });
  return fixes.length ? { ...report, fixes: [...new Set(fixes)] } : report;
}

export const runAnswerLines = (report: RunAnswer, titleOf: TitleOf): string[] => [
  ...runLines(report, titleOf),
  ...(report.fixes ?? []).map((fix) => `fix      ${fix}`),
  ...leftOutLines(report.left ?? []),
];
