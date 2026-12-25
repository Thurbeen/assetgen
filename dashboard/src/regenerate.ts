import { ContractError } from "../../core/src/contract.ts";
import {
  type Asked,
  type AssetPlan,
  assertCanBeAsked,
  planRegenerate,
  regenerateBatches,
  type StepSetting,
} from "../../core/src/regenerate.ts";
import { readRequests, recordRequest } from "../../core/src/regenerate-requests.ts";
import { queueOnHold } from "../../core/src/runner/hold.ts";
import { queueBatch } from "../../core/src/runner/local.ts";
import { queueableBatch, readQueue, Refusal } from "../../core/src/runner/queue.ts";
import type { Batch, QueueEntry } from "../../core/src/runner/schema.ts";
import { queueAsRun } from "../../core/src/runner/stage-settings.ts";
import { batchTitles, regenerateTitle } from "../../core/src/runner/titles.ts";
import { audit } from "./access.ts";
import type { Input, Scope } from "./api.ts";
import { versionNumber } from "./asset-versions.ts";
import type { AccessControl } from "./config.ts";
import { type DryRunReport, dryRunOf } from "./dry-run.ts";
import { wrongUsage } from "./input.ts";
import { Refused } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";

export type Regenerate = Asked & { assets: string[]; comment: string };

export type PlannedAsset = Omit<AssetPlan, "part"> & { batch: string | null };

export type QueuedBatch = {
  batch: string;
  title: string;
  state: string;
  reason?: string;
  release?: string;
  next?: string;
  warning?: string;
};

export type Planned = { comment: string; title: string; assets: PlannedAsset[]; costs: DryRunReport[] };
export type Regenerated = Planned & { batches: QueuedBatch[]; dry_run?: true };

export type Plan = { planned: Planned; batches: Batch[]; renting: Set<string> };

const asIfQueued = (batch: Batch): QueueEntry => ({
  version: 2,
  state: "queued",
  added_at: new Date().toISOString(),
  batch,
});

export function planOf(scope: Scope, { assets, comment, ...asked }: Regenerate): Plan {
  const store = storeOf(scope);
  const named = [...new Set(assets)];
  const plans = named.map((asset) => planRegenerate(store, asset, asked));
  const batches = regenerateBatches(store, plans, comment);
  const entries = batches.map(asIfQueued);
  const names = new Set(batches.map(({ name }) => name));
  const renting = new Set(
    queueAsRun(store, undefined, entries)
      .filter(({ batch }) => names.has(batch.name) && batch.stages.some(({ placement }) => placement === "rented"))
      .map(({ batch }) => batch.name),
  );
  const batchOf = (asset: string) => batches.find((batch) => batch.assets.some(({ id }) => id === asset))?.name ?? null;
  return {
    batches,
    renting,
    planned: {
      comment,
      title: regenerateTitle(named, comment),
      assets: plans.map(({ part: _part, ...plan }) => ({ ...plan, batch: batchOf(plan.asset) })),
      costs: [...renting].map((name) => dryRunOf(scope, name, entries)),
    },
  };
}

export const dryRunAnswer = ({ planned }: Plan): Regenerated => ({
  ...planned,
  assets: planned.assets.map((each) => ({ ...each, batch: null })),
  batches: [],
  dry_run: true,
});

export function queuePlan(scope: Scope, { planned, batches, renting }: Plan): Regenerated {
  const store = storeOf(scope);
  for (const batch of batches) queueableBatch(store, batch, "the new version");
  const warnings = new Map<string, string>();
  for (const batch of batches) {
    if (renting.has(batch.name)) queueOnHold(store, batch, "the new version");
    else {
      const { warning } = queueBatch(store, batch, "the new version", scope.agentTask);
      if (warning) warnings.set(batch.name, warning);
    }
  }
  const titles = batchTitles(readQueue(store));
  return {
    ...planned,
    batches: batches.map(({ name }) => {
      const warning = warnings.get(name);
      return {
        batch: name,
        title: titles.get(name) ?? name,
        state: renting.has(name) ? "on hold" : "queued",
        ...(renting.has(name) ? { release: commandIn(scope, `batch resume ${name}`) } : {}),
        next: commandIn(scope, `batch run ${name}`),
        ...(warning ? { warning } : {}),
      };
    }),
  };
}

function inWords<Result>(work: () => Result): Result {
  try {
    return work();
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textIn = (value: unknown, what: string): string =>
  typeof value === "string" && value.trim() ? value.trim() : wrongUsage(`${what} must be a text that is not empty`);

function assetsIn(value: unknown): string[] {
  const isAList = Array.isArray(value) && value.length > 0 && value.every((each) => typeof each === "string" && each);
  return isAList ? (value as string[]) : wrongUsage("assets must be a list of asset names");
}

function settingsIn(value: unknown): StepSetting[] {
  if (!isObject(value) || !Object.values(value).every(isObject))
    return wrongUsage('settings must be an object of settings by step, as in {"picture":{"seed":2}}');
  return Object.entries(value as Record<string, Record<string, unknown>>).flatMap(([step, settings]) =>
    Object.entries(settings).map(([key, each]) => ({ target: `${step}.${key}`, to: { value: each } })),
  );
}

function whereToStart({ from, version }: Input): Pick<Asked, "from" | "version"> {
  const number = versionNumber(version);
  return {
    ...(from === undefined || from === "" ? {} : { from: textIn(from, "from") }),
    ...(number === undefined ? {} : { version: number }),
  };
}

function settingsInQuery(value: unknown): StepSetting[] {
  if (value === undefined || value === "") return [];
  try {
    return settingsIn(JSON.parse(String(value)));
  } catch (error) {
    if (error instanceof SyntaxError) return wrongUsage("settings must be JSON");
    throw error;
  }
}

export function regeneratePlan(scope: Scope, input: Input): Regenerated {
  const sets = settingsInQuery(input.settings);
  const newSeed = input.new_seed === "true";
  const assets = assetsIn(
    String(input.assets ?? "")
      .split(",")
      .filter(Boolean),
  );
  const everyStep = sets.length === 0 && !newSeed;
  return inWords(() =>
    dryRunAnswer(planOf(scope, { assets, comment: "as recorded", sets, newSeed, everyStep, ...whereToStart(input) })),
  );
}

export const regenerateRequests = (scope: Scope) => inWords(() => ({ requests: readRequests(storeOf(scope)) }));

async function regenerateAsked(scope: Scope, who: string, body: unknown) {
  if (!isObject(body)) return wrongUsage("send a JSON object");
  const asked = { assets: assetsIn(body.assets), comment: textIn(body.comment, "comment"), ...whereToStart(body) };
  if (body.mode === "agent") {
    const store = storeOf(scope);
    inWords(() => {
      for (const asset of asked.assets) assertCanBeAsked(store, asset, asked);
    });
    return { request: await recordRequest(store, { ...asked, asked_by: who }) };
  }
  if (body.mode !== "new-seed" && body.mode !== "settings")
    return wrongUsage("mode must be one of agent, new-seed, settings");
  const newSeed = body.mode === "new-seed";
  const sets = newSeed ? [] : settingsIn(body.settings);
  return inWords(() => queuePlan(scope, planOf(scope, { ...asked, sets, newSeed })));
}

export async function regenerateOnThePage(scope: Scope, control: AccessControl, who: string, body: unknown) {
  const { agentTask } = scope;
  const record = (code: number) => audit(control, who, "regenerate", agentTask ? [agentTask] : [], code);
  try {
    if (agentTask !== undefined)
      throw new Refused(403, `only a person asks for this on the page; refused for ${agentTask}`);
    const answer = await regenerateAsked(scope, who, body);
    record(0);
    return answer;
  } catch (error) {
    record(1);
    throw error;
  }
}
