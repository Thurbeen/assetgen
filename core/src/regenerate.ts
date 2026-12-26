import { WILL_RUN } from "./queued-work.ts";
import { adapterInputName, keptAdapter } from "./adapters.ts";
import { designsIn, PREVIEW_STAGE } from "./designs.ts";
import { versionToOpen } from "./current-version.ts";
import { type Manifest, parseBatch } from "./documents.ts";
import { OWN_STEP } from "./own-step.ts";
import { own } from "./runner/files.ts";
import { canonicalJson, jobKey } from "./runner/key.ts";
import { batchThatRan } from "./runner/local.ts";
import { assertAssetName } from "./runner/names.ts";
import {
  fileWithinRound,
  GATE_NEEDS,
  goesOnWithout,
  isProduced,
  loadManifest,
  RANK,
  type ReviewedAsset,
  reviewedAsset,
} from "./runner/plan.ts";
import { resultsApprovedOf } from "./asked-steps.ts";
import { isCoveredInItsVersion, type StepOfRound } from "./two-decisions.ts";
import { assertRunnerStore, readQueue, Refusal } from "./runner/queue.ts";
import type { Batch, Gate, QueueEntry } from "./runner/schema.ts";
import { regenerateTitle, stepLabel } from "./runner/titles.ts";
import { GATE_2_STAGE, seedsOf, TEXTURE_STAGE, WINNER_STAGE } from "./seeds.ts";
import { changed, type Edit, type NewValue, type Params, seedsIn, type SettingChange } from "./setting-changes.ts";
import { type AssetVersion, isRoundOf, lastOfEachStage, type VersionStep, versionsOf } from "./versions.ts";

const ADDED_MODEL_TOOL = "added-model";
const BATCH_PREFIX = "regenerate";

export type StepSetting = { target: string; to: NewValue };

export type Changes = { sets: StepSetting[]; newSeed: boolean };
export type Asked = Changes & { version?: number; from?: string; everyStep?: boolean };

export type Does = "runs" | "kept" | "stays" | "waits" | "cannot";

export type PlannedStep = {
  step: string;
  label: string;
  does: Does;
  reason?: string;
  changes: SettingChange[];
  settings: Params;
};

type BatchStage = Batch["stages"][number];
type BatchSpec = Batch["assets"][number];
type Approval = NonNullable<BatchSpec["approved"]>[number];
type Part = Pick<Batch, "workers" | "stages"> & { spec: BatchSpec; project: string };

export type AssetPlan = {
  asset: string;
  version: number;
  from_version: number;
  steps: PlannedStep[];
  part: Part;
};

type Read = {
  id: string;
  label: string;
  recorded: VersionStep;
  isOutside: boolean;
  settings: Params;
  source?: Batch;
  definition?: BatchStage;
};

type Pin = { file: string; sha256: string };
type Origin = { from: Read; output: string; pin: Pin } | { pin: Pin } | "adapter" | "unknown";
type Input = { name: string; origin: Origin };
type Step = Read & {
  inputs: Input[];
  producers: Step[];
  does: Does;
  reason?: string;
  params: Params;
  changes: SettingChange[];
};

const has = (step: Read) => Object.keys(step.recorded.record.outputs).length > 0;
const fromStep = ({ origin }: Input) => (typeof origin === "object" && "from" in origin ? origin : undefined);

function readStep(queue: QueueEntry[], asset: string, recorded: VersionStep): Read {
  const { stage, record } = recorded;
  const isOutside = record.run?.origin !== undefined || record.tool.name === ADDED_MODEL_TOOL;
  const source = batchThatRan(queue, { asset, stage }, recorded);
  const definition = source?.stages.find((each) => each.stage === stage);
  const { redo_comments: _answered, ...settings } = record.params;
  return {
    id: stage,
    label: definition?.label ?? stepLabel(stage, isOutside ? { made: "outside" } : undefined),
    recorded,
    isOutside,
    settings,
    ...(source ? { source } : {}),
    ...(definition ? { definition } : {}),
  };
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isNamed = (name: string) => (step: Read) => step.id === name || sameName(step.label, name);

const listed = (steps: Read[]) => steps.map(({ id }) => id).join(", ");

function placeOfFirst(steps: Read[], what: string, from: string | undefined): number {
  if (from === undefined) return 0;
  const at = steps.findIndex(isNamed(from));
  if (at < 0) throw new Refusal(`${what} has no step ${from}: it has ${listed(steps)}`);
  return at;
}

function editsByStep(steps: Read[], what: string, sets: StepSetting[]): Map<Read, Edit[]> {
  const edits = new Map<Read, Edit[]>();
  const names = steps
    .flatMap((step) => [step.id, step.label].map((name) => ({ step, start: `${name}.`.toLowerCase() })))
    .sort((a, b) => b.start.length - a.start.length);
  for (const { target, to } of sets) {
    const found = names.find(({ start }) => target.toLowerCase().startsWith(start));
    if (!found) throw new Refusal(`${what} has no step for ${target}: write STEP.KEY=VALUE, with ${listed(steps)}`);
    edits.set(found.step, [...(edits.get(found.step) ?? []), { key: target.slice(found.start.length), to }]);
  }
  return edits;
}

type Made = { step: Read; output: string; file: string };

class FilesMade {
  readonly #made = new Map<string, Made[]>();
  add(step: Read) {
    const { outputs, inputs } = step.recorded.record;
    const passedOn = new Set(Object.values(inputs));
    for (const [file, sha256] of Object.entries(outputs)) {
      const made = this.#made.get(sha256) ?? [];
      const each = { step, output: fileWithinRound(file), file };
      this.#made.set(sha256, passedOn.has(sha256) ? [...made, each] : [each, ...made]);
    }
  }
  find(name: string, sha256: string): Made | undefined {
    const made = this.#made.get(sha256) ?? [];
    return made.find(({ step }) => name.startsWith(`${step.id}/`)) ?? made[0];
  }
}

const pinnedFor = ({ source, id }: Read, asset: string) =>
  own(source?.assets.find((spec) => spec.id === asset)?.inputs ?? {}, id) ?? {};

function inputsOf(step: Read, asset: string, inThisVersion: FilesMade, inAnyVersion: FilesMade): Input[] {
  const { adapter } = step.recorded.record.params;
  const pins = pinnedFor(step, asset);
  return Object.entries(step.recorded.record.inputs).map(([name, sha256]): Input => {
    const made = inThisVersion.find(name, sha256);
    if (made) return { name, origin: { from: made.step, output: made.output, pin: { file: made.file, sha256 } } };
    const pin = own(pins, name);
    if (pin?.sha256 === sha256) return { name, origin: { pin } };
    if (typeof adapter === "string" && name === adapterInputName(adapter)) return { name, origin: "adapter" };
    const elsewhere = inAnyVersion.find(name, sha256);
    return { name, origin: elsewhere ? { pin: { file: elsewhere.file, sha256 } } : "unknown" };
  });
}

function givesAChoice({ id, recorded }: Read): boolean {
  const files = Object.keys(recorded.record.outputs);
  return (id === PREVIEW_STAGE && designsIn(files) > 1) || (id === GATE_2_STAGE && seedsOf(files).size > 1);
}

const ADD_THE_FILE = "made outside Thurcast: add the new file with thurcast asset add-model";
const BATCH_IS_GONE = "the batch that defined this step is no longer in the queue";

const PICKED_ONCE = "its pick starts the texture, and one texture job runs per asset: compare the shape tries instead";

const TEXTURED_ONCE = "an asset with shape tries gets one texture job, and it already ran";

type Outcome = { does: Does; reason?: string };

function outcomeOf(
  step: Pick<Step, "isOutside" | "definition" | "inputs" | "producers" | "changes"> & Read,
  {
    asset,
    earlier,
    isBeforeTheFirst,
    everyStep,
    isTextured,
  }: { asset: string; earlier: Step[]; isBeforeTheFirst: boolean; everyStep: boolean; isTextured: boolean },
): Outcome {
  if (isBeforeTheFirst) return { does: "kept" };
  const { producers } = step;
  const isMadeAnew = producers.some(({ does }) => does !== "kept");
  const followsNewResults = step.isOutside && producers.length === 0 && earlier.some(({ does }) => does !== "kept");
  const mustRun = !step.isOutside && (everyStep || step.changes.length > 0 || !has(step));
  if (!isMadeAnew && !followsNewResults && !mustRun) return { does: "kept", reason: "nothing changes in it" };
  if (step.isOutside) return { does: "cannot", reason: ADD_THE_FILE };
  const missing = producers.find(({ does }) => does === "cannot" || does === "waits");
  if (missing) return { does: "waits", reason: `waits for ${missing.label}` };
  const choice = producers.find((producer) => producer.does === "runs" && givesAChoice(producer));
  if (choice?.id === GATE_2_STAGE && isTextured)
    return {
      does: "cannot",
      reason: `the texture of ${asset} already ran, so no other seed of ${choice.label} can be picked: one texture job runs per asset`,
    };
  if (choice) return { does: "waits", reason: `waits for your choice at ${choice.label}, which starts it` };
  if (step.id === WINNER_STAGE) return { does: "cannot", reason: PICKED_ONCE };
  if (step.id === TEXTURE_STAGE && isTextured && earlier.some(({ id }) => id === WINNER_STAGE))
    return { does: "cannot", reason: TEXTURED_ONCE };
  if (!step.definition) return { does: "cannot", reason: BATCH_IS_GONE };
  const lost = step.inputs.find(({ origin }) => origin === "unknown");
  if (lost) return { does: "cannot", reason: `no record of the asset holds its input ${lost.name}` };
  return { does: "runs" };
}

function usedSeedsOf(queue: QueueEntry[], asset: string, stage: string, recorded: Params[]): Set<number> {
  const queued = queue.flatMap(({ batch }) => {
    const spec = batch.assets.find(({ id }) => id === asset);
    const definition = batch.stages.find((each) => each.stage === stage);
    return spec && definition ? [{ ...definition.params, ...own(spec.params, stage) }] : [];
  });
  return new Set([...recorded, ...queued].flatMap(seedsIn));
}

function adapterChange(store: string, { inputs, recorded }: Step): SettingChange[] {
  const input = inputs.find(({ origin }) => origin === "adapter");
  if (!input) return [];
  const old = own(recorded.record.inputs, input.name);
  const now = keptAdapter(store, String(recorded.record.params.adapter))?.sha256;
  return old === now ? [] : [{ key: input.name, old, new: now }];
}

const isOwnStep = ({ source, definition }: Read) => {
  const transport = own(source?.workers ?? {}, definition?.worker ?? "")?.transport;
  return transport?.kind === "in-process" && transport.stage === OWN_STEP;
};

function markTheStepsLeftOut(steps: Step[]): Step[] {
  const usedByTheNewVersion = new Set<Step>();
  const visit = (step: Step) => {
    for (const producer of step.producers)
      if (!usedByTheNewVersion.has(producer)) {
        usedByTheNewVersion.add(producer);
        visit(producer);
      }
  };
  for (const step of steps) if (step.does !== "kept") visit(step);
  for (const step of steps)
    if (step.does === "kept" && !usedByTheNewVersion.has(step)) {
      step.does = "stays";
      step.reason = `no step that runs again uses it: it stays in Version ${step.recorded.version}`;
    }
  return steps;
}

function refuseTheSameJob(ofEveryVersion: VersionStep[], asset: string, step: Step) {
  if (step.does !== "runs" || step.producers.some(({ does }) => does === "runs")) return;
  const { tool, image, inputs } = step.recorded.record;
  const key = jobKey({ stage: step.id, asset, inputs, params: step.params, tool, image });
  const made = ofEveryVersion.find(
    ({ record }) => record.job_key === key && (isProduced(record) || record.state === "redo"),
  );
  if (made)
    throw new Refusal(
      `these settings give the ${step.label} that Version ${made.version} of ${asset} already has: change another one`,
    );
}

const strictest = (first: Gate, others: (Gate | undefined)[]): Gate =>
  others.reduce<Gate>((most, gate) => (gate && RANK[GATE_NEEDS[gate]] > RANK[GATE_NEEDS[most]] ? gate : most), first);

const approvalsIn = ({ source }: Read, asset: string): Approval[] =>
  source?.assets.find(({ id }) => id === asset)?.approved ?? [];

function gateBefore(asset: string, consumer: Step, producer: Read): Gate | undefined {
  const { source, definition } = consumer;
  const isNeeded = definition?.needs.includes(producer.id);
  const needed = isNeeded ? source?.stages.find(({ stage }) => stage === producer.id)?.gate : undefined;
  const approved = approvalsIn(consumer, asset).filter(({ stage }) => stage === producer.id);
  const [first, ...others] = [needed ?? [], approved.map(({ gate }) => gate ?? "owner")].flat();
  return first && strictest(first, others);
}

type IsCovered = (step: StepOfRound) => boolean;

function coveredPictures(
  store: string,
  reviewed: ReviewedAsset,
  versions: AssetVersion[],
  queue: QueueEntry[],
): IsCovered {
  let approvedIn3d: StepOfRound[] | undefined;
  return ({ round, stage }) => {
    const state = own(own(reviewed.manifest.rounds, round)?.stages ?? {}, stage)?.state;
    if (state !== "checked" && state !== "qa-passed") return false;
    approvedIn3d ??= resultsApprovedOf(store, reviewed, queue);
    return isCoveredInItsVersion(versions, approvedIn3d, { round, stage });
  };
}

function refuseAClosedGate(store: string, asset: string, isCovered: IsCovered, consumer: Step, kept: Step) {
  const { record, round } = kept.recorded;
  const { state } = record;
  const asked = gateBefore(asset, consumer, kept);
  const mayGoOn =
    isCovered({ stage: kept.id, round }) || goesOnWithout(store, asset, record, { stage: kept.id, round }, undefined);
  const gate = asked === "owner" && mayGoOn ? "checks" : asked;
  const needs = gate ? GATE_NEEDS[gate] : "produced";
  if (RANK[state] < RANK[needs])
    throw new Refusal(
      `${kept.label} of ${asset} is kept and it is ${state}, and ${consumer.label} needs it ${needs}: start from ${kept.id}, or review it first`,
    );
}

function takesOf(asset: string, consumer: Step, producer: Step): BatchStage["takes"] {
  const pins = pinnedFor(consumer, asset);
  const isGivenByNeed = consumer.definition?.needs.includes(producer.id);
  const given = consumer.inputs.flatMap((input) => {
    const made = fromStep(input);
    return made?.from.id === producer.id ? [[input.name, made.output] as const] : [];
  });
  if (isGivenByNeed && !given.some(([name]) => own(pins, name))) {
    const asBefore = own(consumer.definition?.takes ?? {}, producer.id);
    return asBefore ? { [producer.id]: asBefore } : {};
  }
  return { [producer.id]: Object.fromEntries(given) };
}

function stageOf(asset: string, step: Step, worker: string, gate: Gate): BatchStage {
  const running = step.producers.filter(({ does }) => does === "runs");
  const { takes: _before, ...definition } = step.definition as BatchStage;
  const takes = Object.assign({}, ...running.map((producer) => takesOf(asset, step, producer)));
  const { placement, account, gpu } = step.recorded.record.run?.where ?? {};
  return {
    ...definition,
    worker,
    needs: running.map(({ id }) => id),
    ...(Object.keys(takes).length ? { takes } : {}),
    params: {},
    gate,
    ...(placement ? { placement } : {}),
    ...(account ? { account } : {}),
    ...(placement === "local" && gpu?.name ? { gpu: gpu.name } : {}),
  };
}

function pinsOf(step: Step): NonNullable<BatchSpec["inputs"]>[string] {
  const running = new Set(step.producers.filter(({ does }) => does === "runs").map(({ id }) => id));
  return Object.fromEntries(
    step.inputs.flatMap(({ name, origin }) => {
      if (typeof origin === "string") return [];
      const isMadeAnew = "from" in origin && running.has(origin.from.id);
      return isMadeAnew ? [] : [[name, origin.pin]];
    }),
  );
}

function addWorker(workers: Batch["workers"], name: string, worker: Batch["workers"][string]): string {
  for (let n = 1; ; n += 1) {
    const free = n === 1 ? name : `${name}-${n}`;
    const taken = own(workers, free);
    if (taken && canonicalJson(taken) !== canonicalJson(worker)) continue;
    workers[free] = worker;
    return free;
  }
}

function addTheWorkerItAsks(workers: Batch["workers"], { params, source, label }: Step) {
  const name = params.redraw_worker;
  const worker = typeof name === "string" ? own(source?.workers ?? {}, name) : undefined;
  if (typeof name === "string" && worker && addWorker(workers, name, worker) !== name)
    throw new Refusal(`${label} asks the worker ${name}, and two batches define it differently: use --from`);
}

function approvalsToKeep(isCovered: IsCovered, asset: string, running: Step[]): Approval[] {
  const kept = new Map<string, Approval>();
  const runs = new Set(running.map(({ id }) => id));
  const add = ({ stage, round, gate = "owner" }: Approval) => {
    const key = `${stage}/${round}`;
    const both = strictest(gate, kept.has(key) ? [kept.get(key)?.gate ?? "owner"] : []);
    kept.set(key, { stage, round, ...(both === "owner" ? {} : { gate: both }) });
  };
  for (const step of running) {
    for (const approval of approvalsIn(step, asset)) if (!runs.has(approval.stage)) add(approval);
    for (const producer of step.producers) {
      const gate = gateBefore(asset, step, producer);
      if (producer.does === "kept" && gate) add({ stage: producer.id, round: producer.recorded.round, gate });
    }
  }
  return [...kept.values()].map((approval) =>
    approval.gate === undefined && isCovered(approval) ? { ...approval, gate: "checks" } : approval,
  );
}

function gateOf(asset: string, step: Step, running: Step[]): Gate {
  const consumers = running.filter(({ producers }) => producers.some(({ id }) => id === step.id));
  return strictest(
    step.definition?.gate ?? "checks",
    consumers.map((consumer) => gateBefore(asset, consumer, step)),
  );
}

function partOf(manifest: Manifest, isCovered: IsCovered, asset: string, steps: Step[]): Part {
  const running = steps.filter(({ does }) => does === "runs");
  const workers: Batch["workers"] = {};
  const kept = approvalsToKeep(isCovered, asset, running);
  const stages = running.map((step) => {
    const { worker: name } = step.definition as BatchStage;
    const worker = own(step.source?.workers ?? {}, name) as Batch["workers"][string];
    const added = addWorker(workers, name, worker);
    addTheWorkerItAsks(workers, step);
    return stageOf(asset, step, added, gateOf(asset, step, running));
  });
  const pins = running.map((step) => [step.id, pinsOf(step)] as const).filter(([, each]) => Object.keys(each).length);
  const { brief, longest_seconds: longest } = running[0]?.source?.assets.find(({ id }) => id === asset) ?? {};
  return {
    project: manifest.project,
    workers,
    stages,
    spec: {
      id: asset,
      kind: manifest.kind,
      params: Object.fromEntries(running.map(({ id, params }) => [id, params])),
      ...(pins.length ? { inputs: Object.fromEntries(pins) } : {}),
      ...(kept.length ? { approved: kept } : {}),
      ...(brief ? { brief } : {}),
      ...(longest === undefined ? {} : { longest_seconds: longest }),
    },
  };
}

const startsFrom = ({ batch }: QueueEntry, asset: string) => own(batch.regenerates?.from ?? {}, asset);
const isStillToRun = ({ state }: QueueEntry) => WILL_RUN.has(state) || state === "stopped";

function refuseTheSamePlan(queue: QueueEntry[], { asset, from_version, part }: AssetPlan) {
  const same = queue.find(
    (entry) =>
      isStillToRun(entry) &&
      startsFrom(entry, asset) === from_version &&
      canonicalJson(entry.batch.assets.find(({ id }) => id === asset)?.params) === canonicalJson(part.spec.params),
  );
  if (same) throw new Refusal(`${asset} is already queued with these settings, in batch ${same.batch.name}`);
}

export function versionToStartFrom(store: string, asset: string, version: number | undefined) {
  assertRunnerStore(store);
  assertAssetName(asset);
  const reviewed = reviewedAsset(store, asset);
  const versions = versionsOf(reviewed?.manifest);
  const chosen =
    version === undefined ? versionToOpen(store, asset, versions) : versions.find(({ number }) => number === version);
  if (!reviewed || versions.length === 0) throw new Refusal(`${asset} has no version yet: nothing has run for it`);
  if (!chosen)
    throw new Refusal(`${asset} has no Version ${version}: it has ${versions.map(({ number }) => number).join(", ")}`);
  return { reviewed, versions, chosen };
}

function stepsRead(queue: QueueEntry[], asset: string, chosen: AssetVersion): Read[] {
  return [...lastOfEachStage(chosen.steps).values()].map((step) => readStep(queue, asset, step));
}

export function assertCanBeAsked(store: string, asset: string, { version, from }: Pick<Asked, "version" | "from">) {
  const { chosen } = versionToStartFrom(store, asset, version);
  placeOfFirst(stepsRead(readQueue(store), asset, chosen), `Version ${chosen.number} of ${asset}`, from);
}

function refuseWithoutAChange(asset: string, { number }: AssetVersion, { newSeed }: Asked) {
  const why = newSeed ? "no step that would run again recorded a seed, so " : "";
  throw new Refusal(
    `${why}nothing would differ from Version ${number} of ${asset}: say what to change with --set STEP.KEY=VALUE or --new-seed`,
  );
}

export function planRegenerate(store: string, asset: string, asked: Asked): AssetPlan {
  const { reviewed, versions, chosen } = versionToStartFrom(store, asset, asked.version);
  const queue = readQueue(store);
  const what = `Version ${chosen.number} of ${asset}`;
  const read = stepsRead(queue, asset, chosen);
  const first = placeOfFirst(read, what, asked.from);
  const edits = editsByStep(read, what, asked.sets);
  const everyStep = asked.everyStep ?? false;
  const inThisVersion = new FilesMade();
  const inAnyVersion = new FilesMade();
  const ofEveryVersion = versions.flatMap(({ steps }) => steps.filter(({ kept }) => !kept));
  for (const step of ofEveryVersion) inAnyVersion.add(readStep([], asset, step));

  const isCovered = coveredPictures(store, reviewed, versions, queue);
  const isTextured = ofEveryVersion.some(({ stage, record }) => stage === TEXTURE_STAGE && isProduced(record));
  const steps: Step[] = [];
  for (const [index, each] of read.entries()) {
    const isBeforeTheFirst = index < first;
    const own = edits.get(each) ?? [];
    if (isBeforeTheFirst && own.length)
      throw new Refusal(`${each.label} is kept, since --from starts at ${read[first]?.label}: it takes no change`);
    const recorded = ofEveryVersion.filter(({ stage }) => stage === each.id).map(({ record }) => record.params);
    const usedSeeds = asked.newSeed && !isBeforeTheFirst ? usedSeedsOf(queue, asset, each.id, recorded) : undefined;
    const settings = { label: each.label, recorded: each.settings, asTyped: isOwnStep(each) };
    const { params, changes } = changed(settings, own, usedSeeds);
    const inputs = inputsOf(each, asset, inThisVersion, inAnyVersion);
    const ids = new Set(inputs.flatMap((input) => fromStep(input)?.from.id ?? []));
    const producers = steps.filter(({ id }) => ids.has(id));
    const step = { ...each, params, changes, inputs, producers };
    const outcome = outcomeOf(step, { asset, earlier: steps, isBeforeTheFirst, everyStep, isTextured });
    if (own.length && outcome.does !== "runs" && outcome.does !== "kept")
      throw new Refusal(`${each.label} does not run again (${outcome.reason}): it takes no change`);
    steps.push({ ...step, ...outcome });
    inThisVersion.add(each);
  }
  if (!everyStep && steps.every(({ changes }) => changes.length === 0)) refuseWithoutAChange(asset, chosen, asked);
  markTheStepsLeftOut(steps);
  const running = steps.filter(({ does }) => does === "runs");
  if (running.length === 0) {
    const why = steps.flatMap(({ does, label, reason }) => (does === "cannot" ? [`${label}: ${reason}`] : []));
    throw new Refusal(`no step of ${what} can run again: ${why.join("; ")}`);
  }
  if (!everyStep) for (const step of running) refuseTheSameJob(ofEveryVersion, asset, step);
  for (const step of running)
    for (const producer of step.producers)
      if (producer.does === "kept" && !everyStep) refuseAClosedGate(store, asset, isCovered, step, producer);
  const queuedBefore = queue.filter(
    (entry) =>
      isStillToRun(entry) &&
      startsFrom(entry, asset) !== undefined &&
      !ofEveryVersion.some(({ round }) => isRoundOf(entry.batch.round, round)),
  );
  const plan: AssetPlan = {
    asset,
    version: (versions.at(-1)?.number ?? 0) + new Set(queuedBefore.map(({ batch }) => batch.round)).size + 1,
    from_version: chosen.number,
    steps: steps.map((step) => ({
      step: step.id,
      label: step.label,
      does: step.does,
      ...(step.reason === undefined ? {} : { reason: step.reason }),
      changes: step.does === "runs" ? [...step.changes, ...adapterChange(store, step)] : [],
      settings: step.params,
    })),
    part: partOf(reviewed.manifest, isCovered, asset, steps),
  };
  if (!everyStep) refuseTheSamePlan(queue, plan);
  return plan;
}

function* freeNames(store: string, assets: string[]) {
  const rounds = assets.flatMap((asset) => Object.keys(loadManifest(store, asset)?.rounds ?? {}));
  const taken = new Set([...readQueue(store).map(({ batch }) => batch.name), ...rounds]);
  for (let n = 1; ; n += 1) if (!taken.has(`${BATCH_PREFIX}-${n}`)) yield `${BATCH_PREFIX}-${n}`;
}

export function regenerateBatches(store: string, plans: AssetPlan[], comment: string): Batch[] {
  const alike = Map.groupBy(plans, ({ part: { project, workers, stages } }) =>
    canonicalJson({ project, workers, stages }),
  );
  const assets = plans.map(({ asset }) => asset);
  const title = regenerateTitle(assets, comment);
  const names = freeNames(store, assets);
  return [...alike.values()].map((together) => {
    const name = names.next().value as string;
    const [{ part }] = together as [AssetPlan];
    return parseBatch(
      {
        version: 2,
        name,
        title,
        project: part.project,
        round: name,
        workers: part.workers,
        stages: part.stages,
        assets: together.map((plan) => plan.part.spec),
        regenerates: {
          comment,
          from: Object.fromEntries(together.map(({ asset, from_version }) => [asset, from_version])),
        },
      },
      "the new version",
    );
  });
}
