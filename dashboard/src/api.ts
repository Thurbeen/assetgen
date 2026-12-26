import { linkDates } from "../../core/src/attached.ts";
import { ContractError } from "../../core/src/contract.ts";
import { readDirections, waiting } from "../../core/src/references/direction.ts";
import { createHash } from "node:crypto";
import { NAME } from "../../core/src/compat.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import type { Said } from "../../core/src/said.ts";
import { capabilityTable } from "../../core/src/capabilities.ts";
import { keptVersions } from "../../core/src/current-version.ts";
import { board } from "./board.ts";
import { bulkEstimate, bulkReview } from "./bulk-review.ts";
import type { Config, Dashboard } from "./config.ts";
import { inbox } from "./inbox.ts";
import { createProject } from "./onboarding.ts";
import { currentBeside } from "./asset-current.ts";
import { assetLine } from "./asset-line.ts";
import { assetSteps, compareVersions, versionNumber, versionOrOrigin } from "./asset-versions.ts";
import { assetTimeline, findings, newestPicture, Refused, reviewState } from "./review.ts";
import {
  addEntry,
  decide,
  direction,
  directionDraft,
  editEntry,
  library,
  newAsset,
  proposals,
  proposeList,
  editProposed,
  createFromList,
  linkToIdeas,
  unlinkFromIdeas,
  origin,
  propose,
  removeEntry,
  renameEntries,
  uploadEntry,
} from "./references.ts";
import { commandIn } from "./scope.ts";
import { regeneratePlan, regenerateRequests } from "./regenerate.ts";
import { rentalState } from "./rental.ts";
import { settingsState } from "./settings.ts";
import { paths, status } from "./status.ts";
import {
  designPick,
  forgottenRentals,
  rerun,
  rerunParams,
  resumeRun,
  stopWaitingForAGpu,
  projectStates,
  runCounts,
  runEstimate,
  stageOnly,
  stageReview,
  steps,
  stepsAndBatches,
  stopAfter,
  workflow,
  readingTheStoreOnce,
} from "./steps.ts";
import { nextDecisionOf, trackOf } from "./pipeline-track.ts";

export type Scope = {
  dashboard: Dashboard;
  config: Config;
  env: NodeJS.ProcessEnv;
  agentTask?: string;
  statedByThePerson?: boolean;
  said?: Said;
};
export type Setup = { configFile: string; env: NodeJS.ProcessEnv; running: boolean };
export type Input = Record<string, unknown>;

export const projectOf = (config: Config) => ({
  id: config.id,
  name: config.name,
  ...(config.profile ? { profile: config.profile } : {}),
});

export function projects(dashboard: Dashboard) {
  return { title: dashboard.title, projects: dashboard.projects.map(projectOf) };
}

function directionsWaiting(config: Config): number {
  try {
    return waiting(readDirections(config.store)) ? 1 : 0;
  } catch {
    return 0;
  }
}

export const summary = (dashboard: Dashboard, config: Config) =>
  readingTheStoreOnce(() => summaryOf(dashboard, config));

function linkDatesOf({ store }: Config): Record<string, string[]> {
  try {
    return linkDates(store);
  } catch (error) {
    if (error instanceof ContractError) return {};
    throw error;
  }
}

const digestOf = (report: unknown) => createHash("sha1").update(JSON.stringify(report)).digest("hex").slice(0, 16);

function summaryOf(dashboard: Dashboard, config: Config) {
  const review = reviewState(config);
  const qa = findings(config);
  const status = projectStates(config);
  const queue = inbox(config);
  return {
    ...projects(dashboard),
    project: projectOf(config),
    kinds: config.kinds,
    palette: Boolean(config.palette),
    device: Boolean(config.device),
    rentals: status.rentals,
    assets: status.assets,
    neverRun: status.neverRun,
    counts: {
      directionsWaiting: directionsWaiting(config),
      review: queue.total,
      toReview: review.toReview.length,
      rigPoseToReview: review.rigPose.filter((item) => !item.last).length,
      approved: review.approved.length,
      commented: review.commented.length,
      waitingQa: review.waitingQa.length,
      openFindings: qa.items.filter((f) => f.open).length,
      forgottenRentals: forgottenRentals(config),
      runs: runCounts(config),
      states: status.states,
    },
    track: trackOf({ dashboard, config, env: process.env }),
    next: nextDecisionOf(config, queue, review),
    workflowDigest: digestOf(workflow(config)),
    reviewDigest: digestOf([...queue.groups.flatMap(({ items }) => items), ...queue.replaced]),
    keptAt: Object.fromEntries(
      Object.entries(keptVersions(config.store)).map(([asset, { kept_at }]) => [asset, kept_at]),
    ),
    attachedAt: linkDatesOf(config),
  };
}

const SHELF_PICTURES = 3;

function shelf(config: Config, assets: string[]): string[] {
  const pictures: string[] = [];
  for (const asset of new Set(assets)) {
    const picture = newestPicture(config, asset);
    if (picture) pictures.push(picture);
    if (pictures.length === SHELF_PICTURES) break;
  }
  return pictures;
}

function queueOf(config: Config): { waiting: number; pictures: string[] } {
  try {
    const queue = inbox(config);
    const waiting = queue.groups.flatMap((group) => group.items.map((item) => item.asset));
    const pictures = shelf(config, waiting);
    if (pictures.length < SHELF_PICTURES)
      pictures.push(
        ...shelf(
          config,
          steps(config).assets.map((asset) => asset.id),
        ).filter((p) => !pictures.includes(p)),
      );
    return { waiting: queue.total, pictures: pictures.slice(0, SHELF_PICTURES) };
  } catch {
    return { waiting: 0, pictures: [] };
  }
}

export const startOf = (config: Config) => ({ ...projectOf(config), ...projectStates(config), ...queueOf(config) });

export function start(dashboard: Dashboard) {
  return {
    title: dashboard.title,
    projects: dashboard.projects.map(startOf),
  };
}

const queuedKind = (store: string, id: string) =>
  readQueue(store)
    .flatMap(({ batch }) => batch.assets)
    .findLast((asset) => asset.id === id)?.kind;

const listedKind = (config: Config, id: string) =>
  queuedKind(config.store, id) ?? steps(config).assets.find((asset) => asset.id === id)?.kind;

function timeline({ dashboard, config }: Scope, input: Input) {
  const id = typeof input.id === "string" ? input.id : "";
  const found = assetTimeline(config, id) ?? assetTimeline(config, id, listedKind(config, id));
  if (!found)
    throw new Refused(
      404,
      `no asset ${id} in this project: ${commandIn({ dashboard, config }, "run list")} shows every asset`,
    );
  return found;
}

async function pick({ config, agentTask, said }: Scope, body: unknown) {
  const picked = await designPick(config, body, agentTask, said);
  if (picked.batch !== null || config.batchA) return picked;
  return {
    ...picked,
    waiting: `project ${config.id} names no batch A template: set its batch_a in the dashboard config, as docs/dashboard.md says, then pick again (${NAME} settings get names the file)`,
  };
}

async function reviewStage(scope: Scope, body: unknown) {
  const recorded = await stageReview(scope.config, body, scope.agentTask, scope.said);
  if (recorded.decision === "redo") return recorded;
  try {
    return { ...recorded, ...currentBeside(scope, recorded.asset) };
  } catch (error) {
    return { ...recorded, current_version_unknown: (error as Error).message };
  }
}

export const PERSONAL_WRITES = {
  "POST /api/references": (scope: Scope, body: unknown) => addEntry(scope, body),
  "POST /api/references/upload": (scope: Scope, body: unknown) => uploadEntry(scope, body),
  "POST /api/references/edit": (scope: Scope, body: unknown) => editEntry(scope, body),
  "POST /api/references/remove": (scope: Scope, body: unknown) => removeEntry(scope, body),
  "POST /api/references/group": (scope: Scope, body: unknown) => renameEntries(scope, body),
  "POST /api/direction/propose": (scope: Scope, body: unknown) => propose(scope, body),
  "POST /api/direction/decide": (scope: Scope, body: unknown) => decide(scope, body),
  "POST /api/assets/create": (scope: Scope, body: unknown) => newAsset(scope, body),
  "POST /api/proposals": (scope: Scope, body: unknown) => proposeList(scope, body),
  "POST /api/proposals/edit": (scope: Scope, body: unknown) => editProposed(scope, body),
  "POST /api/proposals/create": (scope: Scope, body: unknown) => createFromList(scope, body),
  "POST /api/asset/link": (scope: Scope, body: unknown) => linkToIdeas(scope, body),
  "POST /api/asset/unlink": (scope: Scope, body: unknown) => unlinkFromIdeas(scope, body),
};

export const ROUTES = {
  "GET /api/capabilities": () => capabilityTable(),
  "GET /api/projects": ({ dashboard }: Scope) => projects(dashboard),
  "GET /api/start": ({ dashboard }: Scope) => start(dashboard),
  "GET /api/summary": ({ dashboard, config }: Scope) => summary(dashboard, config),
  "GET /api/inbox": ({ config }: Scope) => inbox(config),
  "GET /api/status": ({ config, env }: Scope) => status(config, env),
  "GET /api/workflow": ({ config }: Scope) => workflow(config),
  "GET /api/board": ({ config }: Scope) => board(config),
  "GET /api/paths": ({ config }: Scope) => paths(config),
  "GET /api/steps": ({ config }: Scope) => stepsAndBatches(config),
  "GET /api/asset": timeline,
  "GET /api/asset-steps": (scope: Scope, { asset, version }: Input) =>
    assetSteps(scope, String(asset ?? ""), versionNumber(version)),
  "GET /api/asset-versions": (scope: Scope, { asset }: Input) => assetLine(scope, String(asset ?? "")),
  "GET /api/asset-compare": (scope: Scope, { asset, a, b }: Input) =>
    compareVersions(scope, String(asset ?? ""), { a: versionNumber(a), b: versionOrOrigin(b) }),
  "GET /api/regenerate/plan": regeneratePlan,
  "GET /api/regenerate/requests": regenerateRequests,
  "GET /api/proposals": (scope: Scope) => proposals(scope),
  "GET /api/asset/origin": ({ config }: Scope, input: Input) => origin({ config }, String(input.id ?? "")),
  "GET /api/settings": ({ dashboard, config, env }: Scope) => settingsState(dashboard, config, env),
  "GET /api/settings/rental": ({ config, env }: Scope) => rentalState(config, env),
  "GET /api/estimate": ({ config }: Scope, input: Input) =>
    runEstimate(config, new URLSearchParams(Object.entries(input).map(([key, value]) => [key, String(value)]))),
  "POST /api/designs/pick": pick,
  "POST /api/stage-reviews": reviewStage,
  "POST /api/stage-reviews/bulk": ({ config, agentTask }: Scope, body: unknown) => bulkReview(config, body, agentTask),
  "POST /api/stage-reviews/bulk/estimate": ({ config }: Scope, body: unknown) => bulkEstimate(config, body),
  "GET /api/stages/rerun": ({ config }: Scope, input: Input) =>
    rerunParams(config, new URLSearchParams(Object.entries(input).map(([key, value]) => [key, String(value)]))),
  "POST /api/stages/rerun": ({ config, agentTask }: Scope, body: unknown) => rerun(config, body, agentTask),
  "POST /api/stages/only": ({ config, agentTask }: Scope, body: unknown) => stageOnly(config, body, agentTask),
  "POST /api/batches/stop-after": ({ config }: Scope, body: unknown) => stopAfter(config, body),
  "POST /api/runs/stop-waiting": ({ config }: Scope) => stopWaitingForAGpu(config),
  "POST /api/batches/resume": ({ config, agentTask }: Scope, body: unknown) => resumeRun(config, body, agentTask),
  "GET /api/references": (scope: Scope) => library(scope),
  "GET /api/direction": (scope: Scope) => direction(scope),
  "GET /api/direction/draft": (scope: Scope) => directionDraft(scope),
  ...PERSONAL_WRITES,
  "POST /api/onboarding/project": ({ configFile, env, running }: Setup, body: unknown) =>
    createProject(configFile, body, env, running),
};

export type Route = keyof typeof ROUTES;
