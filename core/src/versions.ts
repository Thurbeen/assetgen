import type { Manifest, StageRecord } from "./documents.ts";

type Recorded = {
  stage: string;
  round: string;
  record: StageRecord;
  comment?: string;
  redoOf?: string;
  writtenVersion?: number;
  at: string;
  producers: Recorded[];
};

export type PlacedStep = Recorded & { version: number; from?: number };

export type VersionStep = Pick<PlacedStep, "stage" | "round" | "record" | "version" | "comment"> & { kept: boolean };

export type VersionTotals = {
  steps: number;
  seconds: number;
  cost: number;
  without_seconds: number;
  without_cost: number;
};

export type AssetVersion = {
  number: number;
  at: string;
  comment?: string;
  from?: number;
  steps: VersionStep[];
  totals: VersionTotals;
};

export type StepToPlace = {
  stage: string;
  producers: PlacedStep[];
  redone?: PlacedStep;
  requestedAt?: string;
  isSameRun: (step: PlacedStep) => boolean;
};

export type Placement = { version: number; from?: number };

export const endOf = ({ stop, run }: StageRecord) => stop?.at ?? run?.ended_at ?? run?.started_at;

const hasOutputs = ({ record }: Recorded) => Object.keys(record.outputs).length > 0;
const timeOf = ({ at }: Recorded) => Date.parse(at);

function recordedIn(manifest: Manifest): Recorded[] {
  return Object.entries(manifest.rounds).flatMap(([round, { created_at, stages, comment, redo_of, version }]) =>
    Object.entries(stages).map(([stage, record], index) => ({
      stage,
      round,
      record,
      at: record.run?.started_at ?? created_at,
      producers: [],
      ...(comment === undefined ? {} : { comment }),
      ...(index === 0 && redo_of !== undefined ? { redoOf: redo_of } : {}),
      ...(version === undefined ? {} : { writtenVersion: version }),
    })),
  );
}

type Giver<Step> = { step: Step; outputs: Set<string>; inputs: Set<string>; gives: number };

function producerOf<Step extends Recorded>(
  givers: Giver<Step>[],
  [name, sha256]: [string, string],
  before: number,
): Step | undefined {
  const made = givers.filter(({ outputs }) => outputs.has(sha256));
  const named = made.filter(({ step }) => name.startsWith(`${step.stage}/`));
  const originators = made.filter(({ inputs }) => !inputs.has(sha256));
  const possible = named.length ? named : originators;
  const most = Math.max(...possible.map(({ gives }) => gives));
  const candidates = possible.filter(({ gives }) => gives === most).map(({ step }) => step);
  return candidates.findLast((step) => timeOf(step) <= before) ?? candidates[0];
}

export function producersOf<Step extends Recorded>(
  steps: Step[],
  inputs: Record<string, string>,
  before = Number.POSITIVE_INFINITY,
): Step[] {
  const wanted = new Set(Object.values(inputs));
  const givers = steps.flatMap((step) => {
    const outputs = new Set(Object.values(step.record.outputs));
    const gives = [...wanted].filter((sha256) => outputs.has(sha256)).length;
    return gives ? [{ step, outputs, inputs: new Set(Object.values(step.record.inputs)), gives }] : [];
  });
  return [...new Set(Object.entries(inputs).flatMap((input) => producerOf(givers, input, before) ?? []))];
}

function inNeedsThenTimeOrder(steps: Recorded[]): Recorded[] {
  const waiting = new Set(steps.toSorted((a, b) => timeOf(a) - timeOf(b)));
  const ordered: Recorded[] = [];
  while (waiting.size) {
    const next = [...waiting].find(({ producers }) => !producers.some((step) => waiting.has(step))) ?? [...waiting][0];
    if (!next) break;
    waiting.delete(next);
    ordered.push(next);
  }
  return ordered;
}

function keptIn(placed: PlacedStep[], version: number): Set<Recorded> {
  const mine = placed.filter((step) => step.version === version);
  const stages = new Set(mine.map(({ stage }) => stage));
  const kept = new Set<Recorded>();
  const visit = (step: Recorded) => {
    for (const producer of step.producers)
      if (!mine.includes(producer as PlacedStep) && !kept.has(producer)) {
        kept.add(producer);
        visit(producer);
      }
  };
  for (const step of mine) visit(step);
  return new Set([...kept].filter(({ stage }) => !stages.has(stage)));
}

const holds = (placed: PlacedStep[], version: number, stage: string) =>
  placed.some((step) => step.version === version && step.stage === stage && hasOutputs(step)) ||
  [...keptIn(placed, version)].some((step) => step.stage === stage);

export function placementOf(placed: PlacedStep[], job: StepToPlace): Placement {
  if (placed.length === 0) return { version: 1 };
  const newest = Math.max(...placed.map(({ version }) => version));
  const start = job.producers.length ? Math.max(...job.producers.map(({ version }) => version)) : newest;
  if (!job.redone && !holds(placed, start, job.stage)) return { version: start };
  const from = job.redone?.version ?? start;
  const askedAt = job.requestedAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(job.requestedAt);
  const joined = placed.findLast(
    (step) =>
      step.version > from &&
      job.isSameRun(step) &&
      timeOf(step) > askedAt &&
      !placed.some((other) => other.version === step.version && other.stage === job.stage),
  );
  if (joined) return { version: joined.version, from };
  const madeFrom = Math.max(from, ...job.producers.map(({ version }) => version));
  return { version: newest + 1, from: madeFrom };
}

export const isRoundOf = (first: string, round: string) => round === first || round.startsWith(`${first}-`);

export type StepToRegenerate = { producers: PlacedStep[]; round: string; from: number };

export function regeneratedPlacement(placed: PlacedStep[], { producers, round, from }: StepToRegenerate): Placement {
  const mine = placed.filter((step) => isRoundOf(round, step.round));
  const madeFrom = producers.filter((step) => mine.includes(step)).map(({ version }) => version);
  if (mine.length)
    return {
      version: madeFrom.length ? Math.max(...madeFrom) : Math.min(...mine.map(({ version }) => version)),
      from,
    };
  return { version: Math.max(0, ...placed.map(({ version }) => version)) + 1, from };
}

export function roundToRedraw(placed: PlacedStep[], version: number, stage: string): string | undefined {
  const own = placed.filter((step) => step.version === version);
  return (own.findLast((step) => step.stage === stage) ?? own[0])?.round;
}

export function lastOfEachStage(steps: VersionStep[]): Map<string, VersionStep> {
  const last = new Map<string, VersionStep>();
  for (const step of steps) {
    const before = last.get(step.stage);
    const isUnfinishedRepeat =
      before && Object.keys(before.record.outputs).length > 0 && Object.keys(step.record.outputs).length === 0;
    if (!isUnfinishedRepeat) last.set(step.stage, step);
  }
  return last;
}

const isSameRunAs =
  ({ round, record }: Recorded) =>
  (other: PlacedStep) =>
    record.run?.batch !== undefined && other.record.run?.batch !== undefined
      ? record.run.batch === other.record.run.batch
      : other.round === round;

export function placedSteps(manifest: Manifest | undefined): PlacedStep[] {
  if (!manifest) return [];
  const steps = recordedIn(manifest);
  for (const step of steps)
    step.producers = producersOf(
      steps.filter((other) => other !== step),
      step.record.inputs,
      timeOf(step),
    );
  const placed: PlacedStep[] = [];
  for (const step of inNeedsThenTimeOrder(steps)) {
    const redone = placed.find(({ round, stage }) => round === step.redoOf && stage === step.stage);
    const redrawn = redone ? undefined : placed.find(({ round }) => round === step.redoOf)?.version;
    const { version, from: madeFrom } = placementOf(placed, {
      stage: step.stage,
      producers: placed.filter((other) => step.producers.includes(other)),
      ...(redone ? { redone } : {}),
      isSameRun: isSameRunAs(step),
    });
    const number = step.writtenVersion ?? version;
    const from = redrawn ?? madeFrom;
    placed.push(
      Object.assign(step, { version: number, ...(from !== undefined && from < number ? { from } : {}) }) as PlacedStep,
    );
  }
  return placed;
}

const sum = (values: (number | undefined)[]) => values.reduce<number>((total, value) => total + (value ?? 0), 0);

export function totalsOf(steps: Pick<PlacedStep, "record">[]): VersionTotals {
  const seconds = steps.map(({ record }) => record.run?.seconds);
  const costs = steps.map(({ record }) => record.run?.cost?.usd);
  const missing = (values: unknown[]) => values.filter((value) => value === undefined).length;
  return {
    steps: steps.length,
    seconds: sum(seconds),
    cost: sum(costs),
    without_seconds: missing(seconds),
    without_cost: missing(costs),
  };
}

export function versionsOf(manifest: Manifest | undefined): AssetVersion[] {
  const placed = placedSteps(manifest);
  const numbers = [...new Set(placed.map(({ version }) => version))].sort((a, b) => a - b);
  return numbers.flatMap((number, index) => {
    const mine = placed.filter(({ version }) => version === number);
    const [first] = mine;
    if (!first) return [];
    const kept = keptIn(placed, number);
    const comment = mine.find((step) => step.comment)?.comment;
    const from = mine.find((step) => step.from !== undefined)?.from ?? numbers[index - 1];
    return [
      {
        number,
        at: first.at,
        ...(comment === undefined ? {} : { comment }),
        ...(from === undefined ? {} : { from }),
        steps: placed
          .filter((step) => step.version === number || kept.has(step))
          .map((step) => ({
            stage: step.stage,
            round: step.round,
            record: step.record,
            version: step.version,
            ...(step.comment === undefined ? {} : { comment: step.comment }),
            kept: step.version !== number,
          })),
        totals: totalsOf(mine),
      },
    ];
  });
}
