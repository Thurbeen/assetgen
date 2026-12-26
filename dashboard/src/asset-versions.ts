import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { attachedTo, isSameOrigin, type Origin } from "../../core/src/attached.ts";
import { placeOf } from "../../core/src/bulk.ts";
import { ContractError } from "../../core/src/contract.ts";
import { versionToOpen } from "../../core/src/current-version.ts";
import type { StageRecord } from "../../core/src/documents.ts";
import { modelOf as reportedModel } from "../../core/src/models.ts";
import { canonicalJson } from "../../core/src/runner/key.ts";
import { fileWithinRound, reviewedManifest } from "../../core/src/runner/plan.ts";
import { readQueue, Refusal } from "../../core/src/runner/queue.ts";
import type { QueueEntry } from "../../core/src/runner/schema.ts";
import { batchTitles, dayOf, stepLabel } from "../../core/src/runner/titles.ts";
import { mediaOf, type StepFile } from "../../core/src/steps.ts";
import type { Difference } from "../../core/src/setting-differences.ts";
import { changedSettings, sameFilesBetween, settingsOf } from "../../core/src/version-changes.ts";
import { previewOfVersion } from "../../core/src/version-line.ts";
import {
  type AssetVersion,
  lastOfEachStage,
  type VersionStep,
  type VersionTotals,
  versionsOf,
} from "../../core/src/versions.ts";
import type { Scope } from "./api.ts";
import { Refused } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";
import { reportOf } from "./steps.ts";

type Run = NonNullable<StageRecord["run"]>;

export type VersionHeading = {
  version: number;
  title: string;
  at: string;
  comment: string | null;
  started_from: number | null;
  totals: VersionTotals;
};

export type StepFacts = {
  step: string;
  label: string;
  state: string;
  kept: { version: number; round: string } | null;
  round: string;
  job_key: string;
  comment: string | null;
  files: (StepFile & { place: string })[];
  tool: { name: string; version: string };
  model: { name: string | null; repository: string | null; revision: string | null; licence: string | null };
  settings: Record<string, unknown>;
  seed: number | null;
  where: {
    place: "this-computer" | "rented" | null;
    machine: string | null;
    provider: string | null;
    cpu: boolean;
    gpu: string | null;
    gpu_count: number | null;
    gpu_memory_mib: number | null;
  };
  metrics: Record<string, unknown>;
  seconds: number | null;
  cost: number | null;
  started_at: string | null;
  started_by: Run["started_by"] | null;
  batch: { name: string; title: string } | null;
  made_outside: { with: string | null; licence: string | null } | null;
  error: string | null;
};

export type HeldStep = { version: number; step: string; round: string; kept: boolean; batch: string | null };

export type AssetStepsReport = {
  asset: string;
  versions: VersionHeading[];
  held: HeldStep[];
  version: number | null;
  steps: StepFacts[];
};

type Change<Value> = { old: Value; new: Value };

export type ComparedStep = Omit<StepFacts, "settings">;

export type StepPair = {
  step: string;
  label: string;
  a: ComparedStep | null;
  b: ComparedStep | null;
  same_record: boolean;
  same_settings: boolean | null;
  changed: {
    settings: Difference[];
    model: Change<StepFacts["model"]> | null;
    place: Change<StepFacts["where"]> | null;
    seconds: Change<number | null> | null;
    cost: Change<number | null> | null;
  };
};

type ComparedVersion = VersionHeading & { preview: string | null; from?: string };
export type Comparison = {
  asset: string;
  a: ComparedVersion;
  b: ComparedVersion;
  steps: StepPair[];
  not_compared?: string;
};

const ADDED_MODEL_TOOL = "added-model";

export const versionTitle = ({ number, at, comment }: Pick<AssetVersion, "number" | "at" | "comment">) =>
  [`Version ${number}`, dayOf(at), ...(comment ? [comment] : [])].join(" · ");

const headingOf = ({ number, at, comment, from, totals }: AssetVersion): VersionHeading => ({
  version: number,
  title: versionTitle({ number, at, ...(comment === undefined ? {} : { comment }) }),
  at,
  comment: comment ?? null,
  started_from: from ?? null,
  totals,
});

function modelOf({ run, provenance, params }: StageRecord): StepFacts["model"] {
  const { licence: _notInTheRecord, ...older } = reportedModel(provenance.model_revision) ?? {};
  const licence = typeof params.licence === "string" ? params.licence : null;
  return { name: null, repository: null, revision: null, licence, ...(run ? run.model : older) };
}

function whereOf({ where }: Partial<Run>): StepFacts["where"] {
  return {
    place: where?.place ?? null,
    machine: where?.machine ?? null,
    provider: where?.provider ?? null,
    cpu: where?.cpu ?? false,
    gpu: where?.gpu?.name ?? null,
    gpu_count: where?.gpu?.count ?? null,
    gpu_memory_mib: where?.gpu?.memory_mib ?? null,
  };
}

function outsideOf({ run, tool }: StageRecord): StepFacts["made_outside"] {
  if (!run?.origin && tool.name !== ADDED_MODEL_TOOL) return null;
  return { with: run?.origin?.with ?? null, licence: run?.origin?.licence ?? null };
}

type Reading = {
  store: string;
  asset: string;
  titles: Map<string, string>;
  labelOf: (stage: string, batch: string) => string | undefined;
};

const labelKey = (batch: string, stage: string) => `${batch}/${stage}`;
const batchLabels = (entries: QueueEntry[]) =>
  new Map(
    entries.flatMap(({ batch }) =>
      batch.stages.flatMap(({ stage, label }) => (label ? [[labelKey(batch.name, stage), label] as const] : [])),
    ),
  );

function factsOf({ store, asset, titles, labelOf }: Reading, step: VersionStep): StepFacts {
  const { stage, round, record, version, kept, comment } = step;
  const run = record.run ?? {};
  const outside = outsideOf(record);
  return {
    step: stage,
    label: labelOf(stage, run.batch ?? "") ?? stepLabel(stage, outside ? { made: "outside" } : undefined),
    state: record.state,
    kept: kept ? { version, round } : null,
    round,
    job_key: record.job_key,
    comment: comment ?? null,
    files: Object.entries(record.outputs).map(([path, sha256]) => ({
      name: fileWithinRound(path),
      path: `${asset}/${path}`,
      sha256,
      media: mediaOf(path),
      place: placeOf(store, `${asset}/${path}`),
    })),
    tool: record.tool,
    model: modelOf(record),
    settings: settingsOf(record),
    seed: record.provenance.seed,
    where: whereOf(run),
    metrics: record.metrics,
    seconds: run.seconds ?? null,
    cost: run.cost?.usd ?? null,
    started_at: run.started_at ?? null,
    started_by: run.started_by ?? null,
    batch: run.batch === undefined ? null : { name: run.batch, title: titles.get(run.batch) ?? run.batch },
    made_outside: outside,
    error: record.error ?? null,
  };
}

export const hasManifest = (store: string, asset: string) =>
  existsSync(store) && readdirSync(store).includes(asset) && existsSync(join(store, asset, "manifest.json"));

function readVersions(scope: Scope, asset: string): { reading: Reading; versions: AssetVersion[] } {
  const store = storeOf(scope);
  if (!hasManifest(store, asset) && !reportOf(scope.config).assets.some(({ id }) => id === asset))
    throw new Refused(404, `no asset ${asset} in this project: ${commandIn(scope, "run list")} shows every asset`);
  try {
    const versions = versionsOf(reviewedManifest(store, asset));
    const entries = readQueue(store);
    const labels = batchLabels(entries);
    const labelOf = (stage: string, batch: string) =>
      scope.config.steps.labels[stage] ?? labels.get(labelKey(batch, stage));
    return { reading: { store, asset, titles: batchTitles(entries), labelOf }, versions };
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}

export function versionNamed(asset: string, versions: AssetVersion[], number: number): AssetVersion {
  const found = versions.find((version) => version.number === number);
  if (found) return found;
  const known = versions.map((version) => version.number).join(", ") || "none yet";
  throw new Refused(404, `${asset} has no Version ${number}: it has ${known}`);
}

export function versionNumber(value: unknown): number | undefined {
  if (value === undefined || value === "") return undefined;
  const number = /^[1-9][0-9]{0,8}$/.test(String(value)) ? Number(value) : undefined;
  if (number === undefined) throw new Refused(400, `${String(value)} is not a version: give its number, such as 2`);
  return number;
}

const heldBy =
  ({ titles }: Reading) =>
  ({ number, steps }: AssetVersion): HeldStep[] =>
    steps.map(({ stage, round, kept, record: { run } }) => ({
      version: number,
      step: stage,
      round,
      kept,
      batch: run?.batch === undefined ? null : (titles.get(run.batch) ?? null),
    }));

export function assetSteps(scope: Scope, asset: string, number: number | undefined): AssetStepsReport {
  const { reading, versions } = readVersions(scope, asset);
  const chosen =
    number === undefined ? versionToOpen(scope.config.store, asset, versions) : versionNamed(asset, versions, number);
  return {
    asset,
    versions: versions.map(headingOf),
    held: versions.flatMap(heldBy(reading)),
    version: chosen?.number ?? null,
    steps: (chosen?.steps ?? []).map((step) => factsOf(reading, step)),
  };
}

function stagesOfBoth(a: string[], b: string[]): string[] {
  const all = [...a];
  let after = -1;
  for (const stage of b) {
    const at = all.indexOf(stage);
    if (at >= 0) after = Math.max(after, at);
    else all.splice(++after, 0, stage);
  }
  return all;
}

const changeOf = <Value>(old: Value, now: Value): Change<Value> | null =>
  canonicalJson(old) === canonicalJson(now) ? null : { old, new: now };

const NOTHING_CHANGED: StepPair["changed"] = { settings: [], model: null, place: null, seconds: null, cost: null };

function comparedStep(reading: Reading, step: VersionStep): ComparedStep {
  const { settings: _saidAsDifferences, ...facts } = factsOf(reading, step);
  return facts;
}

function pairOf(
  reading: Reading,
  left: VersionStep | undefined,
  right: VersionStep | undefined,
  sameFiles: ReturnType<typeof sameFilesBetween>,
): StepPair[] {
  const a = left ? comparedStep(reading, left) : null;
  const b = right ? comparedStep(reading, right) : null;
  const { step, label } = b ?? a ?? {};
  if (step === undefined || label === undefined) return [];
  if (!left || !right || !a || !b)
    return [{ step, label, a, b, same_record: false, same_settings: null, changed: NOTHING_CHANGED }];
  const { list, recorded } = changedSettings(left.record, right.record, sameFiles);
  const settings = list.map(({ build }) => build());
  return [
    {
      step,
      label,
      a,
      b,
      same_record: left.record === right.record,
      same_settings: recorded ? settings.length === 0 : null,
      changed: {
        settings,
        model: changeOf(a.model, b.model),
        place: changeOf(a.where, b.where),
        seconds: changeOf(a.seconds, b.seconds),
        cost: changeOf(a.cost, b.cost),
      },
    },
  ];
}

const ORIGIN = /^(.+)@([^@]+)$/;

export function versionOrOrigin(value: unknown): number | Origin | undefined {
  const [, from, version] = ORIGIN.exec(typeof value === "string" ? value : "") ?? [];
  const number = versionNumber(version ?? value);
  return from === undefined || number === undefined ? number : { from, version: number };
}

function compareWithAttached(scope: Scope, asset: string, number: number | undefined, origin: Origin): Comparison {
  if (number === undefined) throw new Refused(400, `name the version of ${asset} to compare with ${origin.from}`);
  if (!attachedTo(storeOf(scope), asset).some(isSameOrigin(origin)))
    throw new Refused(409, `Version ${origin.version} of ${origin.from} is not attached to ${asset}`);
  const [own, other] = [readVersions(scope, asset), readVersions(scope, origin.from)];
  const a = versionNamed(asset, own.versions, number);
  const b = versionNamed(origin.from, other.versions, origin.version);
  const [none, sameFiles] = [undefined, sameFilesBetween(a, b)];
  return {
    asset,
    a: { ...headingOf(a), preview: previewOfVersion(asset, a) },
    b: { ...headingOf(b), preview: previewOfVersion(origin.from, b), from: origin.from },
    steps: [
      ...a.steps.flatMap((step) => pairOf(own.reading, step, none, sameFiles)),
      ...b.steps.flatMap((step) => pairOf(other.reading, none, step, sameFiles)),
    ],
    not_compared: "made under another name",
  };
}

export function refusedInWords<Result>(read: () => Result): Result {
  try {
    return read();
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}

type Compared = { a: number | undefined; b: number | Origin | undefined };

export const compareVersions = (scope: Scope, asset: string, pair: Compared): Comparison =>
  refusedInWords(() => comparisonOf(scope, asset, pair));

function comparisonOf(scope: Scope, asset: string, { a: first, b: second }: Compared): Comparison {
  if (typeof second === "object") return compareWithAttached(scope, asset, first, second);
  const numbers = { a: first, b: second };
  if ((numbers.a === undefined) !== (numbers.b === undefined))
    throw new Refused(400, "name two versions to compare, or none for the two newest");
  const { reading, versions } = readVersions(scope, asset);
  if (versions.length < 2)
    throw new Refused(409, `a comparison needs two versions: ${asset} has ${versions.length || "none yet"}`);
  const [a, b] = [numbers.a ?? versions.at(-2)?.number, numbers.b ?? versions.at(-1)?.number].map((number) =>
    versionNamed(asset, versions, number ?? 0),
  ) as [AssetVersion, AssetVersion];
  const sameFiles = sameFilesBetween(a, b);
  const [left, right] = [lastOfEachStage(a.steps), lastOfEachStage(b.steps)];
  return {
    asset,
    a: { ...headingOf(a), preview: previewOfVersion(asset, a) },
    b: { ...headingOf(b), preview: previewOfVersion(asset, b) },
    steps: stagesOfBoth([...left.keys()], [...right.keys()]).flatMap((stage) =>
      pairOf(reading, left.get(stage), right.get(stage), sameFiles),
    ),
  };
}
