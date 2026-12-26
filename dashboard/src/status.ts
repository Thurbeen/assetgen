import { envVar, NAME } from "../../core/src/compat.ts";
import {
  type BatchPath,
  type PathAsset,
  type PathBatch,
  type PathsReport,
  type PathStep,
  pathsOf,
} from "../../core/src/paths.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import { readDirections, waiting as directionWaiting } from "../../core/src/references/direction.ts";
import { type GrantState, grantState } from "../../core/src/rental/allowance.ts";
import { agentCapOf } from "../../core/src/rental/settings.ts";
import type { ResultType } from "../../core/src/result-type.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import type { TitleOf } from "../../core/src/runner/titles.ts";
import { readRequests } from "../../core/src/regenerate-requests.ts";
import type { RegenerateRequest } from "../../core/src/schema/regenerate.ts";
import { assetList, countsByType, type ListedAsset } from "./asset-list.ts";
import type { Config } from "./config.ts";
import { type IdeaCounts, ideaCounts, ideaCountsLine } from "./idea-counts.ts";
import { IMAGE_REVIEW, inbox } from "./inbox.ts";
import {
  type BatchStanding,
  batchStandings,
  heldIn,
  decisionsInEveryRun,
  isFailed,
  isFailedCheck,
  type Placed,
  rowsOf,
  type StageCounts,
  startOf,
  type Waiting,
} from "./standing.ts";
import { newestPicture } from "./review.ts";
import { reportOf, steps } from "./steps.ts";

export type RunningStage = {
  batch: string;
  asset: string;
  stage: string;
  on: string;
  since?: string;
  cost?: number;
  progress?: string;
  doing?: string;
  doing_since?: string;
  silent_since?: string;
  last_sign_at?: string;
};

export type FailedStage = { batch: string; asset: string; stage: string; error: string; next: string };

export type RequestToAnswer = Pick<RegenerateRequest, "id" | "assets" | "comment" | "asked_at"> & { next: string };

export type MachineUp = {
  name: string;
  batch: string;
  gpu_type: string;
  state: string;
  cost: number;
  forgotten: boolean;
};

export type Status = {
  project: string;
  store: string;
  problems: string[];
  runner: { working: boolean; gpu_busy: boolean };
  assets: Record<ResultType, number>;
  ideas: IdeaCounts | null;
  batches: BatchStanding[];
  running: RunningStage[];
  waiting: Waiting[];
  requests: RequestToAnswer[];
  failed: FailedStage[];
  spend: {
    rentals: "on" | "off";
    spent: number;
    ceiling: number | null;
    remaining: number | null;
    agent_cap: number | null;
    grant: GrantState | null;
    machines_up: MachineUp[];
    unreadable_records: number;
  };
};

const ON_THE_PAGE = "on the page: no command yet";

function failedStage(rows: Placed[], row: Placed): FailedStage {
  const { asset, run, step } = row;
  return isFailedCheck(rows, row)
    ? {
        batch: run.batch,
        asset,
        stage: step.stage,
        error: step.detail,
        next: `${NAME} batch rerun ${asset} ${step.stage} --set KEY=VALUE`,
      }
    : { batch: run.batch, asset, stage: step.stage, error: step.error || step.detail, next: startOf(run.batch) };
}

function imagesToReview(config: Config): Waiting[] {
  return inbox(config)
    .groups.flatMap((group) => group.items)
    .filter((item) => item.stage === IMAGE_REVIEW)
    .map(({ asset, round }) => ({ for: "you", what: "review its images", asset, round, next: ON_THE_PAGE }));
}

function directionToConfirm(store: string): Waiting[] {
  try {
    const proposed = directionWaiting(readDirections(store));
    const next = `${NAME} direction confirm ${proposed?.version}`;
    return proposed ? [{ for: "you", what: `confirm direction ${proposed.version}`, next }] : [];
  } catch {
    return [];
  }
}

function runningStage({ asset, run, step }: Placed): RunningStage {
  const { progress, rental } = step;
  return {
    batch: run.batch,
    asset,
    stage: step.stage,
    on: rental ? `a rented ${rental.gpu_type}` : "this machine",
    ...(step.started_at ? { since: step.started_at } : {}),
    ...(rental ? { cost: rental.cost } : {}),
    ...(progress?.step !== undefined && progress.total !== undefined
      ? { progress: `${progress.step} of ${progress.total}${progress.unit ? ` ${progress.unit}` : ""}` }
      : {}),
    ...(progress?.since && progress.message ? { doing: progress.message, doing_since: progress.since } : {}),
    ...(progress?.silent_since ? { silent_since: progress.silent_since } : {}),
    ...(progress?.last_sign_at ? { last_sign_at: progress.last_sign_at } : {}),
  };
}

function grantOf(store: string, problems: string[]): GrantState | null {
  try {
    return grantState(store) ?? null;
  } catch (error) {
    problems.push(`the budget granted to agents cannot be read: ${(error as Error).message}`);
    return null;
  }
}

function requestsToAnswer(store: string, problems: string[]): RequestToAnswer[] {
  try {
    return readRequests(store)
      .filter(({ state }) => state === "open")
      .map(({ id, assets, comment, asked_at }) => ({
        id,
        assets,
        comment,
        asked_at,
        next: `${NAME} asset regenerate --request ${id}`,
      }));
  } catch (error) {
    problems.push(`the requests to regenerate an asset cannot be read: ${(error as Error).message}`);
    return [];
  }
}

function agentCap(store: string): { cap: number | null; problems: string[] } {
  try {
    return { cap: agentCapOf(store), problems: [] };
  } catch (error) {
    return { cap: null, problems: [`the rental settings cannot be read: ${(error as Error).message}`] };
  }
}

function ideasOf(store: string, assets: ListedAsset[], problems: string[]): IdeaCounts | null {
  try {
    return ideaCounts(
      store,
      assets.map(({ asset }) => asset),
    );
  } catch (error) {
    problems.push(`the ideas cannot be read: ${(error as Error).message}`);
    return null;
  }
}

export function status(config: Config, env: NodeJS.ProcessEnv = process.env): Status {
  const report = steps(config);
  const runnerWorks = isHeld(runnerLockName(config.store));
  const rows = rowsOf(report);
  const decisions = decisionsInEveryRun(report);
  const waiting = [...decisions, ...imagesToReview(config), ...directionToConfirm(config.store)];
  const batches = batchStandings(report, runnerWorks, heldIn(report, config.store)).map(
    ({ name, title, standing, stages, approval, reason, next }): BatchStanding => ({
      name,
      ...(title === undefined ? {} : { title }),
      standing,
      stages,
      ...(approval === undefined ? {} : { approval }),
      ...(reason === undefined ? {} : { reason }),
      ...(next === undefined ? {} : { next }),
    }),
  );
  const { rentals } = report;
  const { cap, problems } = agentCap(config.store);
  const grant = grantOf(config.store, problems);
  const requests = requestsToAnswer(config.store, problems);
  const assets = assetList(config);
  const ideas = ideasOf(config.store, assets, problems);
  return {
    project: config.id,
    store: config.store,
    problems: ["reason" in report ? [report.reason] : [], problems].flat(),
    runner: { working: runnerWorks, gpu_busy: isHeld(envVar(env, "GPU_LOCK") || GPU_LOCK_NAME) },
    assets: countsByType(assets),
    ideas,
    batches,
    running: runnerWorks ? rows.filter(({ step }) => step.state === "running").map(runningStage) : [],
    waiting,
    requests,
    failed: rows.filter((row) => isFailed(rows, row)).map((row) => failedStage(rows, row)),
    spend: {
      rentals: rentals.enabled ? "on" : "off",
      spent: rentals.spent,
      ceiling: rentals.ceiling,
      remaining: rentals.remaining,
      agent_cap: cap,
      grant,
      machines_up: rentals.instances
        .filter((instance) => instance.state !== "deleted")
        .map(({ name, batch, gpu_type, state, cost, forgotten }) => ({
          name,
          batch,
          gpu_type,
          state,
          cost,
          forgotten,
        })),
      unreadable_records: rentals.unreadable.length,
    },
  };
}

const usd = (amount: number) => `$${amount.toFixed(2)}`;
const HEADING_WIDTH = 22;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;
export const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

const YEAR_MONTH_DAY = "sv-SE";
export const localDay = (time: Date) => time.toLocaleDateString(YEAR_MONTH_DAY);

function clock(at: string, now: Date): string {
  const time = new Date(at);
  const hours = time.toTimeString().slice(0, 5);
  return localDay(time) === localDay(now) ? hours : `${localDay(time)} ${hours}`;
}

const NO_APPROVAL = "no approval asked";

const countsOf = ({ done, failed, total }: StageCounts) =>
  `${done} of ${total} stages done${failed ? `, ${failed} failed` : ""}`;

function batchRows(
  found: Status,
  { name, title = name, standing, stages, approval, reason, next }: BatchStanding,
): string[] {
  const failures = found.failed.filter((each) => each.batch === name);
  const nexts = [...new Set([...failures.map((each) => each.next), ...(next ? [next] : [])])];
  return [
    row(standing, [title, countsOf(stages), approval && NO_APPROVAL, reason].filter(Boolean).join("  ")),
    ...failures.map((each) => row("", `${each.asset} ${each.stage}: ${firstLine(each.error)}`)),
    ...nexts.map((each) => row("", `next: ${each}`)),
  ];
}

function runningRow(each: RunningStage, now: Date, titleOf: TitleOf): string {
  const since = each.since ? ` since ${clock(each.since, now)}` : "";
  const progress = each.progress ? `, ${each.progress}` : "";
  const doingSince = each.silent_since ?? each.doing_since;
  const doing = each.doing && doingSince ? `, ${each.doing} since ${clock(doingSince, now)}` : "";
  const sign = each.last_sign_at ? `, last sign of life ${clock(each.last_sign_at, now)}` : "";
  const cost = each.cost === undefined ? "" : `, ${usd(each.cost)} so far`;
  return row(
    "running",
    `${titleOf(each.batch)}  ${each.asset} ${each.stage}, on ${each.on}${since}${progress}${doing}${sign}${cost}`,
  );
}

const budgetLine = ({ standing, left, amount, expires_at }: GrantState) =>
  standing === "active"
    ? `${usd(left)} left of ${usd(amount)} granted until ${expires_at}; revoke it with: ${NAME} rental revoke`
    : `${standing}: ${usd(left)} was left of ${usd(amount)}; agents rent nothing over the agent cap`;

export function statusLines(found: Status, now = new Date(), titleOf: TitleOf = (name) => name): string[] {
  const { spend } = found;
  const lines = [
    `project ${found.project}`,
    ...found.problems.map((problem) => row("problem", problem)),
    ...found.running.map((each) => runningRow(each, now, titleOf)),
    ...found.waiting.map((each) =>
      row(`waiting for ${each.for}`, `${each.asset ?? ""}  ${each.what}: ${each.next}`.trim()),
    ),
    ...found.requests.flatMap((each) => [
      row("asked to regenerate", `${each.assets.join(", ")}  "${firstLine(each.comment)}"`),
      row("", `next: ${each.next}`),
    ]),
    ...(found.batches.length ? ["batches"] : []),
    ...found.batches.flatMap((batch) => batchRows(found, batch)),
    ...spend.machines_up.map((machine) =>
      row(
        machine.forgotten ? "machine forgotten" : "machine up",
        `${machine.name}  ${machine.gpu_type} for ${titleOf(machine.batch)}, ${usd(machine.cost)} so far`,
      ),
    ),
    ...(spend.unreadable_records
      ? [row("machine unknown", `${spend.unreadable_records} rental records cannot be read: a machine may still be up`)]
      : []),
  ];
  if (lines.length === 1) lines.push(row("nothing", "runs, waits or failed"));
  if (found.runner.gpu_busy && found.running.length === 0)
    lines.push(row("gpu", "another program holds this machine's GPU"));
  lines.push(row("assets", `${found.assets["2d"]} in 2D, ${found.assets["3d"]} in 3D`));
  if (found.ideas?.total) lines.push(row("ideas", ideaCountsLine(found.ideas)));
  const ceiling = spend.ceiling === null ? "no ceiling" : `ceiling ${usd(spend.ceiling)}`;
  const cap = spend.agent_cap === null ? "agent cap unknown" : `agent cap ${usd(spend.agent_cap)} per machine`;
  lines.push(row("spend", `rentals ${spend.rentals}, ${usd(spend.spent)} spent, ${ceiling}, ${cap}`));
  if (spend.grant) lines.push(row("budget", budgetLine(spend.grant)));
  return lines;
}

function withPicture(config: Config, asset: PathAsset): PathAsset {
  const picture = newestPicture(config, asset.asset);
  return picture ? { ...asset, picture } : asset;
}

export function batchPaths(config: Config): PathsReport {
  const report = reportOf(config);
  const { pipeline } = pipelineOf(config.store, config.project);
  return pathsOf(report, pipeline, {
    runnerWorks: isHeld(runnerLockName(config.store)),
    held: heldIn(report, config.store),
  });
}

export function pathPictures(config: Config) {
  const { paths, answers } = batchPaths(config);
  const pictured = (assets: PathAsset[]) => assets.map((asset) => withPicture(config, asset));
  return {
    paths: paths.map(({ steps }) => ({ steps: steps.map(({ name, shown }) => ({ name, shown: pictured(shown) })) })),
    answers: { finished: { shown: pictured(answers.finished.shown) } },
  };
}

export function paths(config: Config): PathsReport {
  const found = batchPaths(config);
  const pictured = (assets: PathAsset[]) => assets.map((asset) => withPicture(config, asset));
  const { finished } = found.answers;
  return {
    paths: found.paths.map((path) => ({
      ...path,
      steps: path.steps.map((step) => ({ ...step, shown: pictured(step.shown) })),
    })),
    answers: {
      ...found.answers,
      finished: { ...finished, shown: pictured(finished.shown) },
      waitingForYou: inbox(config).total,
    },
  };
}

const listed = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(", ");

function stepLine({ name, counts, where }: PathStep): string {
  const states = Object.entries(counts)
    .filter(([, jobs]) => jobs > 0)
    .map(([state, jobs]) => `${jobs} ${state.replaceAll("-", " ")}`);
  return `    ${name}  ${listed(...states, ...where)}`;
}

function batchLine({
  name,
  title = name,
  standing,
  done,
  total,
  running,
  failed,
  cost,
  started_by,
  reason,
  redone,
}: PathBatch): string {
  const starter = started_by && (started_by.kind === "person" ? started_by.who : started_by.name);
  return `    ${title}  ${listed(
    standing,
    total > 0 && `${done} of ${total} jobs done`,
    running > 0 && `${running} running`,
    failed > 0 && `${failed} failed`,
    cost > 0 && usd(cost),
    starter && `started by ${starter}`,
    reason,
    redone !== undefined && `${redone} taken over by a later batch`,
  )}`;
}

const pathLinesOf = ({ label, steps, batches, approval, next }: BatchPath): string[] => [
  label,
  ...(approval === "none asked" ? [`  ${NO_APPROVAL}`] : []),
  ...(steps.length ? ["  steps", ...steps.map(stepLine)] : []),
  "  batches",
  ...batches.map(batchLine),
  ...(next ? [`  next in the pipeline: ${next.step}`] : []),
];

export const pathLines = ({ paths: found }: PathsReport): string =>
  found.map((path) => pathLinesOf(path).join("\n")).join("\n\n") || "no batch yet";
