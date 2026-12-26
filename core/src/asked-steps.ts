import { keptVersion } from "./current-version.ts";
import type { Manifest, StageRecord } from "./documents.ts";
import { firstMissing } from "./files-as-made.ts";
import { NAME } from "./compat.ts";
import { GATE_2_STAGE, seedsOf, WINNER_STAGE } from "./seeds.ts";
import { jobsOf, WILL_RUN } from "./queued-work.ts";
import {
  isSameStep,
  type Continuation,
  type ReviewItem,
  whatReviewAsks,
  type StepOfRound,
  type Undecided,
  type UndecidedSteps,
} from "./review-asks.ts";
import { own } from "./runner/files.ts";
import {
  applyReviews,
  entryProblems,
  GATE_NEEDS,
  loadManifests,
  RANK,
  readReviews,
  type Reviewed,
  type ReviewedAsset,
  reviewedAsset,
  type StagePlan,
  type Manifests,
} from "./runner/plan.ts";
import { readQueue, Refusal } from "./runner/queue.ts";
import type { Gate, QueueEntry } from "./runner/schema.ts";
import {
  type GateOf,
  isAPlainPicture,
  modelOf,
  modelThatAsks,
  pictureOf,
  resultIn3d,
  willMakeAModel,
  coveringVersion,
} from "./two-decisions.ts";
import { readingManifestsOnce } from "./store.ts";
import { alreadyTextured, texturedTry } from "./textured-try.ts";
import { type AssetVersion, type VersionStep, versionsOf } from "./versions.ts";

export type Planned = Pick<QueueEntry, "batch" | "state"> & { plans: StagePlan[] };

const hasFailed = (plan: StagePlan) =>
  plan.kind === "failed" ||
  (plan.kind === "waiting" && plan.blockedByFailure === true) ||
  (plan.kind === "runnable" && (plan.previous?.state === "failed" || plan.previous?.state === "stopped"));

function stagesThatFollow({ batch, state, plans }: Planned, { round, stage }: StepOfRound): boolean {
  if (!WILL_RUN.has(state)) return false;
  const planOf = new Map(plans.map((plan) => [plan.stage, plan]));
  const made = planOf.get(stage);
  if (made?.kind !== "done" || made.round !== round) return false;
  const last = batch.stages.findIndex((each) => each.stage === batch.stop_after);
  const comesFromIt = new Set([stage]);
  const steps = last < 0 ? batch.stages : batch.stages.slice(0, last + 1);
  return steps.some(({ stage: next, needs, gate }) => {
    const asksForAModel = gate === "owner" && willMakeAModel(next);
    const plan = planOf.get(next);
    const canStart = needs.every((need) => planOf.get(need)?.kind === "done" || comesFromIt.has(need));
    if (!plan || hasFailed(plan) || !canStart || !needs.some((need) => comesFromIt.has(need))) return false;
    comesFromIt.add(next);
    return plan.kind !== "done" && asksForAModel;
  });
}

const isOpenAt = (gate: Gate, { state }: StageRecord) =>
  RANK[state] >= RANK.checked && RANK[state] < RANK[GATE_NEEDS[gate]];

const isChosenByAnAgent = (decisions: Reviewed["decisions"], record: StageRecord) =>
  decisions.get(record)?.chosenBy !== undefined;

type Made = StepOfRound & { record: StageRecord; gate: Gate };

const doneIn = (planned: Pick<Planned, "batch" | "plans">[]): Made[] =>
  planned.flatMap(({ batch, plans }) =>
    plans.flatMap((plan) => {
      if (plan.kind !== "done") return [];
      const { round, stage, record } = plan;
      const written = batch.stages.find((each) => each.stage === stage)?.gate ?? "checks";
      return [{ round, stage, record, gate: written }];
    }),
  );

export function gatesOf(planned: Pick<Planned, "batch" | "plans">[]): GateOf {
  const made = doneIn(planned);
  return ({ round, stage, record }) => {
    const itsOwnBatch = planned.filter(({ batch }) => batch.name === record.run?.batch);
    const written = [
      ...itsOwnBatch
        .flatMap(({ batch }) => batch.stages.filter((each) => each.stage === stage))
        .map(({ gate }) => gate),
      ...made.filter(isSameStep({ round, stage })).map((each) => each.gate),
    ];
    return (["owner", "qa"] as const).find((gate) => written.includes(gate)) ?? "checks";
  };
}

function howToContinue(
  manifest: Manifest,
  { round, stage, record }: StepOfRound & { record: StageRecord },
): Continuation {
  const asset = manifest.id;
  const seeds = stage === GATE_2_STAGE ? [...seedsOf(Object.keys(record.outputs))] : [];
  const seed = seeds.length > 1 ? "N" : seeds[0]?.replace("seed-", "");
  const textured = seeds.length > 1 || stage === WINNER_STAGE ? texturedTry(manifest) : undefined;
  if (textured) return { because: alreadyTextured(asset, textured) };
  const choice = seed ? ` --seed ${seed}` : stage === WINNER_STAGE ? " --try best" : "";
  return { next: `${NAME} review approve ${asset} ${round} ${stage}${choice} --comment "WHY"` };
}

function pictureToDecide(versions: AssetVersion[], approvedIn3d: StepOfRound[], gateOf: GateOf) {
  const isCovered = (step: VersionStep) => coveringVersion(versions, approvedIn3d, step) !== undefined;
  return (version: AssetVersion): VersionStep | undefined =>
    pictureOf({ ...version, steps: version.steps.filter((step) => !isCovered(step)) }, gateOf) ??
    pictureOf(version, gateOf);
}

type Decided = { decisions: Reviewed["decisions"]; approvedIn3d: StepOfRound[] };

function undecidedAmong(manifest: Manifest, planned: Planned[], { decisions, approvedIn3d }: Decided): Undecided[] {
  const versions = versionsOf(manifest);
  const made = doneIn(planned);
  const gateOf = gatesOf(planned);
  const pictureIn = pictureToDecide(versions, approvedIn3d, gateOf);
  const pictures = versions.flatMap((version) => pictureIn(version) ?? []);
  const models = versions.flatMap((version) => modelThatAsks(version, gateOf) ?? []);
  const isTheResult = (step: StepOfRound) =>
    models.some(isSameStep(step)) && !planned.some((entry) => stagesThatFollow(entry, step));
  const undecided = made.flatMap((one): Undecided[] => {
    const { round, stage, record, gate } = one;
    const step = { round, stage };
    if (gate === "qa" && isOpenAt("qa", record)) return [{ ...step, gate }];
    const isChosen = isChosenByAnAgent(decisions, record);
    if (!isChosen && !isOpenAt("owner", record)) return [];
    const isThePicture = pictures.some(isSameStep(step));
    const note = decisions.get(record)?.note;
    if (isThePicture || isTheResult(step)) return [{ ...step, gate: "owner", ...(note ? { void: note } : {}) }];
    if (isChosen || gate !== "owner") return [];
    if (isAPlainPicture(stage, record)) return [{ ...step, gate, isAnEarlierPicture: true }];
    return [{ ...step, gate, goesOn: howToContinue(manifest, one) }];
  });
  return [...new Map(undecided.map((each) => [`${each.round}|${each.stage}|${each.gate}`, each])).values()];
}

export function modelsOnlyChecked(manifest: Manifest, planned: Planned[]): StepOfRound[] {
  const made = doneIn(planned);
  const gateOf = gatesOf(planned);
  return versionsOf(manifest).flatMap((version) => {
    const model = modelThatAsks(version, gateOf) ? undefined : modelOf(version);
    const waitsForQa = made.some((each) => each.gate === "qa" && model !== undefined && isSameStep(model)(each));
    const isLast =
      model?.record.state === "checked" && !waitsForQa && !planned.some((entry) => stagesThatFollow(entry, model));
    return isLast ? [{ round: model.round, stage: model.stage }] : [];
  });
}

function resultsApproved(manifest: Manifest, planned: Planned[], decisions: Reviewed["decisions"]): StepOfRound[] {
  const gateOf = gatesOf(planned);
  const results = versionsOf(manifest).flatMap((version) => resultIn3d(version, gateOf) ?? []);
  return results
    .filter(({ record }) => record.state === "approved" && !isChosenByAnAgent(decisions, record))
    .map(({ round, stage }) => ({ round, stage }));
}

function settledAmong(planned: Planned[], undecided: StepOfRound[]): StepOfRound[] {
  return doneIn(planned)
    .filter((step) => RANK[step.record.state] >= RANK[GATE_NEEDS[step.gate]] && !undecided.some(isSameStep(step)))
    .map(({ round, stage }) => ({ round, stage }));
}

export function undecidedIn(
  store: string,
  manifest: Manifest,
  planned: Planned[],
  decisions: Reviewed["decisions"],
): UndecidedSteps {
  const approvedIn3d = resultsApproved(manifest, planned, decisions);
  const undecidedOf = (isWanted: (entry: Planned) => boolean) =>
    undecidedAmong(manifest, planned.filter(isWanted), { decisions, approvedIn3d });
  const waiting = undecidedOf(({ state }) => state !== "stopped");
  const stopped = undecidedOf(({ state }) => state === "stopped");
  const chosen = doneIn(planned)
    .filter(({ record }) => isChosenByAnAgent(decisions, record))
    .map(({ round, stage }) => ({ round, stage }));
  const notContinued = stopped.filter((step) => step.goesOn && !waiting.some(isSameStep(step)));
  return {
    waiting: [...waiting, ...notContinued],
    settled: settledAmong(planned, [...waiting, ...stopped, ...chosen]),
    chosen,
    approvedIn3d,
    withoutFiles: doneIn(planned)
      .filter(
        (step) =>
          isOpenAt("owner", step.record) &&
          firstMissing(store, { asset: manifest.id, stage: step.stage, outputs: step.record.outputs }),
      )
      .map(({ round, stage }) => ({ round, stage })),
  };
}

const plannedFrom = (
  store: string,
  manifest: Manifest,
  decisions: Reviewed["decisions"],
  entries: QueueEntry[],
): Planned[] =>
  entries.map((entry) => {
    const isRefused = entryProblems(store, entry.batch).length > 0;
    return { ...entry, plans: isRefused ? [] : jobsOf(store, entry, manifest, decisions) };
  });

export const undecidedSteps = (
  store: string,
  manifest: Manifest,
  decisions: Reviewed["decisions"],
  entries: QueueEntry[],
): UndecidedSteps => undecidedIn(store, manifest, plannedFrom(store, manifest, decisions, entries), decisions);

const entriesOf = (store: string, asset: string) =>
  readQueue(store).filter(({ batch }) => batch.assets.some(({ id }) => id === asset));

export const resultsApprovedOf = (
  store: string,
  { manifest, decisions }: ReviewedAsset,
  entries: QueueEntry[],
): StepOfRound[] =>
  resultsApproved(
    manifest,
    plannedFrom(
      store,
      manifest,
      decisions,
      entries.filter(({ batch }) => batch.assets.some(({ id }) => id === manifest.id)),
    ),
    decisions,
  );

export function isOneOfTheTwoDecisions(store: string, asset: string, step: StepOfRound): boolean {
  const reviewed = reviewedAsset(store, asset);
  const record = own(own(reviewed?.manifest.rounds ?? {}, step.round)?.stages ?? {}, step.stage);
  if (!reviewed || !record || isAPlainPicture(step.stage, record)) return true;
  const planned = plannedFrom(store, reviewed.manifest, reviewed.decisions, entriesOf(store, asset));
  const gateOf = gatesOf(planned);
  const versions = versionsOf(reviewed.manifest);
  const approvedIn3d = resultsApproved(reviewed.manifest, planned, reviewed.decisions);
  const pictureIn = pictureToDecide(versions, approvedIn3d, gateOf);
  return versions.some((version) =>
    [pictureIn(version), resultIn3d(version, gateOf)].some(
      (result) => result && isSameStep(step)(result) && !planned.some((entry) => stagesThatFollow(entry, step)),
    ),
  );
}

type Reading = { entries: QueueEntry[]; manifests: Manifests; decisions: Reviewed["decisions"] };

export function withoutWhatNobodyContinued(store: string, plans: StagePlan[], read: Reading): StagePlan[] {
  const { entries, manifests, decisions } = read;
  const isHeldAt = new Map<string, StepOfRound[]>();
  const heldSteps = (asset: string) => {
    const manifest = manifests.get(asset);
    if (!manifest) return [];
    const ofTheAsset = entries.filter(({ batch }) => batch.assets.some(({ id }) => id === asset));
    const held =
      isHeldAt.get(asset) ??
      undecidedSteps(store, manifest, decisions, ofTheAsset).waiting.filter(({ goesOn }) => goesOn !== undefined);
    isHeldAt.set(asset, held);
    return held;
  };
  const left = new Set<string>();
  const nameOf = ({ batch, asset }: StagePlan, stage: string) => `${batch.name}/${asset}/${stage}`;
  return plans.filter((plan) => {
    if (plan.kind !== "waiting") return true;
    const needs = plan.batch.stages.find(({ stage }) => stage === plan.stage)?.needs ?? [];
    const isLeft =
      needs.some((need) => left.has(nameOf(plan, need))) ||
      (plan.behindGatesOf ?? []).some((step) => heldSteps(plan.asset).some(isSameStep(step)));
    if (isLeft) left.add(nameOf(plan, plan.stage));
    return !isLeft;
  });
}

export type AskedOfAPerson = StepOfRound &
  Pick<ReviewItem, "group" | "version" | "picture" | "settles"> & {
    asset: string;
    kind: string;
    record: StageRecord;
    missing?: string;
    void?: string;
  };

export const askedOfAPerson = (store: string, assets?: string[]): AskedOfAPerson[] =>
  readingManifestsOnce(() => readAskedOfAPerson(store, assets && new Set(assets)));

function readAskedOfAPerson(store: string, only: Set<string> | undefined): AskedOfAPerson[] {
  const isAsked = (asset: string) => only === undefined || only.has(asset);
  const entries = readQueue(store).filter(({ batch }) => batch.assets.some(({ id }) => isAsked(id)));
  const manifests = loadManifests(store, entries);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const asked = [...manifests.values()].filter(({ id }) => isAsked(id));
  return asked.flatMap((manifest) => {
    const { id: asset, kind } = manifest;
    const ofTheAsset = entries.filter(({ batch }) => batch.assets.some(({ id }) => id === asset));
    const undecided = undecidedSteps(store, manifest, decisions, ofTheAsset);
    const { asks, asksNothing } = whatReviewAsks(
      asset,
      versionsOf(manifest),
      undecided,
      keptVersion(store, asset)?.version,
    );
    const missingFiles = asksNothing.filter(({ why }) => why === "file missing");
    return [...asks, ...missingFiles].flatMap(({ round, stage, group, version, picture, settles }) => {
      const isIt = isSameStep({ round, stage });
      const record = own(own(manifest.rounds, round)?.stages ?? {}, stage);
      const forAPerson = undecided.waiting.find((each) => each.gate === "owner" && isIt(each));
      if (!record || !forAPerson) return [];
      const missing = firstMissing(store, { asset, stage, outputs: record.outputs });
      const item = { asset, kind, round, stage, group, version, record };
      return [
        {
          ...item,
          ...(picture ? { picture } : {}),
          ...(settles ? { settles } : {}),
          ...(missing ? { missing } : {}),
          ...(forAPerson.void ? { void: forAPerson.void } : {}),
        },
      ];
    });
  });
}

export const DECISIONS_OF_AN_ASSET = ["picture", "model"] as const;
export type DecisionOfAnAsset = (typeof DECISIONS_OF_AN_ASSET)[number];

export function stepToDecide(store: string, asset: string, what: DecisionOfAnAsset): StepOfRound {
  const reviewed = reviewedAsset(store, asset);
  const nothing = new Refusal(`${asset} has no ${what} to decide on; nothing changed`);
  if (!reviewed) throw nothing;
  const { manifest, decisions } = reviewed;
  const planned = plannedFrom(store, manifest, decisions, entriesOf(store, asset));
  const versions = versionsOf(manifest);
  const undecided = undecidedIn(store, manifest, planned, decisions);
  const isForAPerson = (step: StepOfRound) =>
    undecided.waiting.some((each) => each.gate === "owner" && isSameStep(step)(each));
  const type = what === "model" ? "3d" : "2d";
  const asks = whatReviewAsks(asset, versions, undecided, keptVersion(store, asset)?.version).asks.filter(isForAPerson);
  const askedWithItsModel = what === "picture" ? asks.find(({ picture }) => picture)?.picture : undefined;
  const asked = asks.find(({ group }) => group === type) ?? askedWithItsModel;
  const gateOf = gatesOf(planned);
  const pictureIn = pictureToDecide(versions, undecided.approvedIn3d, gateOf);
  const orOnlyChecked: GateOf = (step) => (gateOf(step) === "qa" ? "qa" : "owner");
  const newest = (inVersion: (version: AssetVersion) => VersionStep | undefined) =>
    versions.map(inVersion).findLast((step) => step !== undefined);
  const found =
    asked ??
    (what === "model"
      ? newest((version) => resultIn3d(version, gateOf))
      : newest((version) => pictureIn(version) ?? pictureOf(version, orOnlyChecked)));
  if (!found) throw nothing;
  return { round: found.round, stage: found.stage };
}
