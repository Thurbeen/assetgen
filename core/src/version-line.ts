import { PREVIEW_STAGE } from "./designs.ts";
import { isAnAgentsChoice } from "./decided-by.ts";
import type { Manifest, ManifestV1, Review, StageRecord } from "./documents.ts";
import { RENDER, isFavouriteRender } from "./result-type.ts";
import { own } from "./runner/files.ts";
import { checksNotPassed, fileWithinRound } from "./runner/plan.ts";
import { stepLabel } from "./runner/titles.ts";
import type { KeptVersion } from "./schema/current.ts";
import { mediaOf } from "./steps.ts";
import { isSameStep, type NotAsked, type ReviewAsks, type ReviewItem } from "./review-asks.ts";
import { clipped } from "./setting-differences.ts";
import { type Changes, changesBetween, modelReported, SHORT_REVISION } from "./version-changes.ts";
import { isAPicture } from "./two-decisions.ts";
import { type AssetVersion, lastOfEachStage, totalsOf, type VersionStep, versionsOf } from "./versions.ts";

export const NOT_A_VIEW = /^turntable_\d+\.|\.matte\.png$/;

export type VersionState =
  | "queued"
  | "running"
  | "failed"
  | "stopped"
  | "redo asked"
  | "checked"
  | "approved"
  | `chosen by ${string}`
  | NotAsked["why"];
export type ResultFile = { path: string; preview: string | null };
export type Try = ResultFile & { name: string | null };
export type VersionResult = {
  kind: "picture" | "model";
  step: string;
  label: string;
  furthest: boolean;
  tries: Try[];
  try_count: number;
};
export type Why = { said: string; in: "regenerate" } | { said: string; in: "redo"; on_version: number | null };
export type Fault = { step: string; label: string; state: "failed" | "stopped" | "check not passed"; said: string };
export type MadeWith = {
  step: string;
  label: string;
  program: string;
  model: string | null;
  revision: string | null;
  place: "this-computer" | "rented" | null;
  cpu: boolean;
  gpu: string | null;
  gpu_count: number | null;
  gpu_memory_mib: number | null;
  outside: boolean;
  steps: number;
  seconds: number | null;
  steps_without_seconds: number;
  cost: number | null;
  steps_without_cost: number;
};
export type LineEntry = {
  version: number;
  at: string;
  state: VersionState;
  current: boolean;
  results: VersionResult[];
  preview: string | null;
  kept: { step: string; label: string; version: number }[];
  why: Why | null;
  changed: Changes | null;
  fault: Fault | null;
  made_with: MadeWith | null;
};
export type VersionLine = {
  asset: string;
  current: number | null;
  kept_version?: KeptVersion;
  versions: LineEntry[];
};

const MOST_TRIES_LISTED = 8;
const ROOM_FOR_CHANGES = 25 * 1024;
const LONGEST_FAULT = 300;
const TRY = /(?:^|[-_])(seed|try|design)-(\d+)(?=[-_.])/;
const OTHER_SIDE = /(?:^|[-_])(?:back|left|right|top)(?=[-_.])/;
const FRONT = /(?:^|[-_])front(?=[-_.])|^concept\.png$/;

type RecordedStep = Omit<VersionStep, "kept">;
type Outputs = { step: RecordedStep; images: string[]; models: string[] };

const filesOf = (step: RecordedStep): Outputs => {
  const paths = Object.keys(step.record.outputs);
  return {
    step,
    images: paths.filter((path) => mediaOf(path) === "image" && !NOT_A_VIEW.test(fileWithinRound(path))),
    models: paths.filter((path) => mediaOf(path) === "model"),
  };
};

const tryIn = (path: string): string | null => {
  const [, word, number] = TRY.exec(fileWithinRound(path)) ?? [];
  return word === undefined ? null : `${word} ${number}`;
};

const isRender = (path: string) => RENDER.test(fileWithinRound(path));
const usesAModel = ({ record }: RecordedStep) => Object.keys(record.inputs).some((name) => mediaOf(name) === "model");
const frontOf = (paths: string[]) =>
  paths.find((path) => FRONT.test(fileWithinRound(path))) ??
  paths.find((path) => !OTHER_SIDE.test(fileWithinRound(path))) ??
  paths[0];

const renderOf = (images: string[]): string | undefined => {
  const renders = images.filter(isRender);
  return renders.find((path) => isFavouriteRender(fileWithinRound(path))) ?? renders[0];
};

function runName({ record }: RecordedStep, runs: RecordedStep[]): string | null {
  if (runs.length === 1) return null;
  const isTold = (factOf: (record: StageRecord) => unknown) =>
    new Set(runs.map((run) => factOf(run.record))).size === runs.length;
  if (record.provenance.seed !== null && isTold(({ provenance }) => provenance.seed))
    return `seed ${record.provenance.seed}`;
  const { name } = modelReported(record);
  if (name && isTold((each) => modelReported(each).name)) return name;
  return `try ${runs.findIndex((run) => run.record === record) + 1}`;
}

const labelOf = ({ stage, record }: RecordedStep) => stepLabel(stage, record.run?.origin);

function nameAmong(step: RecordedStep, runs: RecordedStep[]): string | null {
  const ofThisStep = runs.filter(({ stage }) => stage === step.stage);
  const name = runName(step, ofThisStep);
  return ofThisStep.length === runs.length ? name : [labelOf(step), name].filter(Boolean).join(", ");
}

function finalModels(made: Outputs[]): Outputs[] {
  const modelled = made.filter(({ models }) => models.length > 0);
  const last = modelled.at(-1)?.step;
  const isUsed = ({ step, models }: Outputs) => {
    const hashes = new Set(models.map((path) => step.record.outputs[path]));
    return modelled.some(
      (other) => other.step !== step && Object.values(other.step.record.inputs).some((sha256) => hashes.has(sha256)),
    );
  };
  const isBesideTheLast = (each: Outputs) =>
    each.step.round === last?.round && each.step.record.tool.name === last.record.tool.name && !isUsed(each);
  return modelled.filter((each) => each.step.stage === last?.stage || isBesideTheLast(each));
}

function stillsOf({ step, images, models }: Outputs, laterRenders: Outputs[], isOnlyTry: boolean) {
  const own = Map.groupBy(images, tryIn);
  const later = laterRenders.map(({ step: render, images: drawn }) => {
    const inputs = new Set(Object.values(render.record.inputs));
    const drawnFrom = new Set(models.filter((model) => inputs.has(step.record.outputs[model] ?? "")));
    return { drawnFrom, byTry: Map.groupBy(drawn, tryIn) };
  });
  const firstOf = (paths: string[] = []) => renderOf(paths) ?? frontOf(paths);
  return (inFile: string | null, model: string): string | undefined => {
    const itsOwn = isOnlyTry ? renderOf(images) : inFile === null ? undefined : firstOf(own.get(inFile));
    const made = later.flatMap(({ drawnFrom, byTry }) => {
      if (!drawnFrom.has(model)) return [];
      const isNamedByTry = [...byTry.keys()].some((name) => name !== null);
      if (isNamedByTry) return inFile === null ? [] : (byTry.get(inFile) ?? []);
      return drawnFrom.size === 1 ? (byTry.get(null) ?? []) : [];
    });
    return itsOwn ?? firstOf(made);
  };
}

function triesOf(asset: string, runs: Outputs[], kind: VersionResult["kind"], laterRenders: Outputs[]): Try[] {
  const inStore = (path: string | undefined) => (path === undefined ? null : `${asset}/${path}`);
  return runs.flatMap((run) => {
    const byTry = Map.groupBy(kind === "model" ? run.models : run.images, tryIn);
    const stillOf = stillsOf(run, laterRenders, byTry.size === 1);
    const ofRun = nameAmong(
      run.step,
      runs.map(({ step }) => step),
    );
    return [...byTry].flatMap(([inFile, paths]) => {
      const chosen = kind === "model" ? paths.at(-1) : frontOf(paths);
      if (chosen === undefined) return [];
      return [
        {
          name: [ofRun, inFile].filter(Boolean).join(", ") || null,
          path: `${asset}/${chosen}`,
          preview: inStore(kind === "model" ? stillOf(inFile, chosen) : chosen),
        },
      ];
    });
  });
}

const holdsOnlyPictures = ({ images, models }: Outputs) => images.length > 0 && !models.length;
const rendersOfModels = (made: Outputs[]) => made.filter((each) => holdsOnlyPictures(each) && usesAModel(each.step));

function resultsOf(asset: string, steps: RecordedStep[]): VersionResult[] {
  const made = steps.map(filesOf);
  const modelled = finalModels(made);
  const isDrawn = (each: Outputs) => holdsOnlyPictures(each) && !usesAModel(each.step);
  const pictures = made.filter(modelled.length || made.some(isDrawn) ? isDrawn : holdsOnlyPictures);
  const pictured = pictures.filter(({ step }) => step.stage === pictures.at(-1)?.step.stage);
  const laterRenders = rendersOfModels(made);
  const resultOf = (kind: VersionResult["kind"], runs: Outputs[], furthest: boolean): VersionResult[] => {
    const last = runs.at(-1)?.step;
    if (!last) return [];
    const tries = triesOf(asset, runs, kind, laterRenders);
    return [
      {
        kind,
        step: last.stage,
        label: labelOf(last),
        furthest,
        tries: tries.slice(0, MOST_TRIES_LISTED),
        try_count: tries.length,
      },
    ];
  };
  return [...resultOf("picture", pictured, !modelled.length), ...resultOf("model", modelled, true)];
}

function stateOf(own: VersionStep[]): VersionState {
  const states = own.map(({ record }) => record.state);
  const last = [...lastOfEachStage(own).values()];
  const isAt = (...wanted: StageRecord["state"][]) => last.some(({ record }) => wanted.includes(record.state));
  if (states.includes("running")) return "running";
  if (states.includes("queued")) return "queued";
  if (isAt("failed", "produced")) return "failed";
  if (isAt("stopped")) return "stopped";
  if (isAt("redo")) return "redo asked";
  return last.at(-1)?.record.state === "approved" ? "approved" : "checked";
}

function faultOf(own: VersionStep[]): Fault | null {
  const faults = [...lastOfEachStage(own).values()].flatMap(({ stage, record }): Fault[] => {
    const at = { step: stage, label: stepLabel(stage, record.run?.origin) };
    const saying = (state: Fault["state"], said = "") => [{ ...at, state, said: clipped(said.trim(), LONGEST_FAULT) }];
    if (record.state === "failed") return saying("failed", record.error);
    if (record.state === "stopped") return saying("stopped", record.stop?.reason);
    return record.state === "produced" ? saying("check not passed", checksNotPassed(record).join("; ")) : [];
  });
  return faults[0] ?? null;
}

function redoAnswered(asset: string, reviews: Review[], round: string, stage: string): Review | undefined {
  return reviews.findLast(
    (review) =>
      review.asset === asset && review.round === round && review.stage === stage && review.decision === "redo",
  );
}

const saysAll = (comment: string, redo: string) => `; ${comment}; `.includes(`; ${redo}; `);

const lastRedoIn = ({ redo_comments }: StageRecord["params"]): string | undefined => {
  const last = Array.isArray(redo_comments) ? redo_comments.at(-1) : undefined;
  return typeof last === "string" ? last : undefined;
};

type Reading = {
  asset: string;
  manifest: Manifest;
  reviews: Review[];
  versions: AssetVersion[];
  asked: ReviewAsks;
};

function whyOf({ asset, manifest, reviews, versions }: Reading, steps: VersionStep[]): Why | null {
  const versionOfRound = (round: string, stage: string) =>
    versions.flatMap((version) => version.steps).find((step) => step.round === round && step.stage === stage)
      ?.version ?? null;
  const reasons = [...new Set(steps.map(({ round }) => round))].flatMap((name): Why[] => {
    const { redo_of: redrawn, comment, stages = {} } = own(manifest.rounds, name) ?? {};
    const answers = Object.entries(stages).flatMap(([stage, { params }]): Why[] => {
      if (redrawn === undefined) return [];
      const redo = redoAnswered(asset, reviews, redrawn, stage)?.comment ?? lastRedoIn(params);
      const isTheRedo = redo !== undefined && (!comment || saysAll(comment, redo));
      return isTheRedo ? [{ said: comment || redo, in: "redo", on_version: versionOfRound(redrawn, stage) }] : [];
    });
    if (answers[0]) return [answers[0]];
    return comment ? [{ said: comment, in: "regenerate" }] : [];
  });
  return reasons.find((why) => why.in === "regenerate") ?? reasons[0] ?? null;
}

function madeWith(own: VersionStep[]): MadeWith | null {
  const ran = own.filter(({ record }) => record.state !== "queued");
  const step = ran.findLast(({ record }) => Object.keys(modelReported(record)).length > 0) ?? ran.at(-1);
  if (!step) return null;
  const { stage, record } = step;
  const { name, repository, revision } = modelReported(record);
  const where = record.run?.where;
  const totals = totalsOf(ran);
  return {
    step: stage,
    label: stepLabel(stage, record.run?.origin),
    program: record.tool.name,
    model: name ?? repository?.split("/").at(-1) ?? null,
    revision: revision?.slice(0, SHORT_REVISION) ?? null,
    place: where?.place ?? null,
    cpu: where?.cpu ?? false,
    gpu: where?.gpu?.name ?? null,
    gpu_count: where?.gpu?.count ?? null,
    gpu_memory_mib: where?.gpu?.memory_mib ?? null,
    outside: record.run?.origin !== undefined,
    steps: totals.steps,
    seconds: totals.without_seconds === totals.steps ? null : totals.seconds,
    steps_without_seconds: totals.without_seconds,
    cost: totals.without_cost === totals.steps ? null : totals.cost,
    steps_without_cost: totals.without_cost,
  };
}

const lastReviewOf = ({ asset, reviews }: Reading, step: VersionStep | undefined) =>
  step && reviews.findLast((review) => review.asset === asset && isSameStep(step)(review));

const IN_TROUBLE = new Set<StageRecord["state"]>(["failed", "produced", "stopped", "redo"]);

const hasAModel = (step: VersionStep) => filesOf(step).models.length > 0;
const isAPictureMade = (step: VersionStep) => filesOf(step).images.length > 0 && isAPicture(step.stage, step.record);

function resultAPersonApproved(reading: Reading, own: VersionStep[]) {
  const isAModel = own.some(hasAModel);
  const result = isAModel
    ? own.findLast((step) => hasAModel(step) && lastReviewOf(reading, step))
    : own.findLast(isAPictureMade);
  const review = lastReviewOf(reading, result);
  if (!result || !review || result.record.state !== "approved" || isAnAgentsChoice(review)) return undefined;
  const settles = (step: VersionStep) => isAModel || step.stage === PREVIEW_STAGE || isAPictureMade(step);
  return { review, later: own.slice(own.indexOf(result) + 1), settles };
}

const endOf = ({ record: { stop, run } }: VersionStep) => stop?.at ?? run?.ended_at ?? run?.started_at;

function stateSinceAPersonApproved(reading: Reading, own: VersionStep[]): VersionState | undefined {
  const approved = resultAPersonApproved(reading, own);
  if (!approved || own.some(({ record }) => ["running", "queued"].includes(record.state))) return undefined;
  const { review, later, settles } = approved;
  const { asks, asksNothing } = reading.asked;
  if (own.some((step) => asks.some(isSameStep(step)))) return undefined;
  if (later.some((step) => asksNothing.some(isSameStep(step)))) return undefined;
  const isStillOpen = (step: VersionStep) => {
    const at = step.record.state === "redo" ? lastReviewOf(reading, step)?.at : endOf(step);
    const isSinceTheApproval = at !== undefined && Date.parse(at) >= Date.parse(review.at);
    return later.includes(step) || !settles(step) || isSinceTheApproval;
  };
  const open = [...lastOfEachStage(own).values()].filter(
    (step) => IN_TROUBLE.has(step.record.state) && isStillOpen(step),
  );
  return open.length ? stateOf(open) : "approved";
}

function stateShown(reading: Reading, own: VersionStep[]): VersionState {
  const sinceApproved = stateSinceAPersonApproved(reading, own);
  if (sinceApproved) return sinceApproved;
  const { asked } = reading;
  const review = lastReviewOf(reading, own.at(-1));
  const isChosen = stateOf(own) === "approved" && review && isAnAgentsChoice(review);
  const last = own.at(-1);
  if (isChosen && last && asked.asks.some(isSameStep(last))) return "checked";
  const state = isChosen ? "checked" : stateOf(own);
  const isOwn = (step: ReviewItem) => own.some(isSameStep(step));
  const notAsked = asked.asks.some(isOwn) ? undefined : asked.asksNothing.find(isOwn);
  if (state === "checked" && notAsked) return notAsked.why;
  return isChosen ? `chosen by ${review.by}` : state;
}

function entryOf(reading: Reading, version: AssetVersion): Omit<LineEntry, "current"> {
  const own = version.steps.filter(({ kept }) => !kept);
  const results = resultsOf(reading.asset, own);
  const from = reading.versions.find(({ number }) => number === version.from);
  return {
    version: version.number,
    at: version.at,
    state: stateShown(reading, own),
    results,
    preview: previewOf(results),
    kept: version.steps
      .filter(({ kept }) => kept)
      .map((step) => ({
        step: step.stage,
        label: stepLabel(step.stage, step.record.run?.origin),
        version: step.version,
      })),
    why: whyOf(reading, own),
    changed: from ? changesBetween(from, version, ROOM_FOR_CHANGES / reading.versions.length) : null,
    fault: faultOf(own),
    made_with: madeWith(own),
  };
}

const ENDED_WITHOUT_ITS_RESULT = new Set<VersionState>(["failed", "stopped"]);
const WITHOUT_ITS_END = new Set<VersionState>([...ENDED_WITHOUT_ITS_RESULT, "running"]);

export function currentVersion(
  entries: Pick<LineEntry, "version" | "state" | "results">[],
  kept?: KeptVersion,
): number | null {
  const withResult = entries.filter(({ results }) => results.length > 0);
  const current =
    withResult.find(({ version }) => version === kept?.version) ??
    withResult.findLast(({ state }) => !WITHOUT_ITS_END.has(state)) ??
    withResult.at(-1);
  return current?.version ?? null;
}

const lastModelOf = (steps: VersionStep[]) => steps.flatMap((step) => filesOf(step).models).at(-1);

function newestModelOf(asset: string, recorded: AssetVersion[]): string | undefined {
  const versions = recorded.map(({ number, steps }) => {
    const own = steps.filter(({ kept }) => !kept);
    return {
      version: number,
      state: stateOf(own),
      results: resultsOf(asset, own).filter(({ kind }) => kind === "model"),
      model: lastModelOf(own),
    };
  });
  const current = currentVersion(versions);
  return versions.find(({ version }) => version === current)?.model;
}

export function currentModel(manifest: Manifest, recorded = versionsOf(manifest), kept?: KeptVersion): string | null {
  const keptSteps = recorded.find(({ number }) => number === kept?.version)?.steps;
  const model = keptSteps ? lastModelOf(keptSteps) : newestModelOf(manifest.id, recorded);
  return model === undefined ? null : `${manifest.id}/${model}`;
}

export const hasItsResult = (asset: string, step: VersionStep): boolean =>
  !ENDED_WITHOUT_ITS_RESULT.has(stateOf([step])) && resultsOf(asset, [step]).length > 0;

export function versionLine(
  manifest: Manifest,
  reviews: Review[],
  asked: ReviewAsks = { asks: [], asksNothing: [] },
  kept?: KeptVersion,
): VersionLine {
  const reading = { asset: manifest.id, manifest, reviews, versions: versionsOf(manifest), asked };
  const entries = reading.versions.map((version) => entryOf(reading, version));
  const asRecorded = entries.map((entry, index) => ({
    ...entry,
    state: stateOf(reading.versions[index]?.steps.filter(({ kept: isKept }) => !isKept) ?? []),
  }));
  const current = currentVersion(asRecorded, kept);
  return {
    asset: manifest.id,
    current,
    ...(kept && kept.version === current ? { kept_version: kept } : {}),
    versions: entries.map((entry) => ({ ...entry, current: entry.version === current })),
  };
}

export function previewOf(results: VersionResult[]): string | null {
  const furthestFirst = results.toReversed().flatMap(({ tries }) => tries);
  return furthestFirst.find(({ preview }) => preview !== null)?.preview ?? null;
}

export type RecordedModel = { sha256: string; source: string | null; lighter: string | null };
export type PinnedInputs = Record<string, Record<string, { file: string; sha256: string }>>;

const LIGHTER_MODEL = "coarse.glb";

function sourcesOf(made: Outputs[], pinned: PinnedInputs[]): (model: Outputs) => string | undefined {
  const imageOf = new Map(made.flatMap(({ step, images }) => images.map((path) => [step.record.outputs[path], path])));
  const isPicture = (path: string) => mediaOf(path) === "image" && !isRender(path);
  const pictureNamed = (stage: string, [name, sha256]: [string, string]): string[] => {
    const pin = pinned.map((stages) => own(own(stages, stage) ?? {}, name)).find((each) => each?.sha256 === sha256);
    const path = imageOf.get(sha256) ?? pin?.file;
    return path !== undefined && isPicture(path) && !RENDER.test(name) ? [path] : [];
  };
  const sourceOf = ({ step }: Outputs, seen: Set<Outputs>): string | undefined => {
    const inputs = Object.entries(step.record.inputs);
    const pictures = inputs.flatMap((input) => pictureNamed(step.stage, input));
    if (pictures.length) return frontOf(pictures);
    const taken = new Set(inputs.map(([, sha256]) => sha256));
    const before = made.findLast(
      (each) => !seen.has(each) && each.models.some((path) => taken.has(each.step.record.outputs[path] ?? "")),
    );
    return before && sourceOf(before, seen.add(before));
  };
  return (model) => sourceOf(model, new Set([model]));
}

export function modelsIn(
  manifest: Manifest,
  pinned: PinnedInputs[] = [],
  recorded = versionsOf(manifest),
): Map<string, RecordedModel> {
  const made = recorded.flatMap(({ steps }) => steps.filter(({ kept }) => !kept).map(filesOf));
  const sourceOf = sourcesOf(made, pinned);
  const inStore = (path: string | undefined) => (path === undefined ? null : `${manifest.id}/${path}`);
  return new Map(
    made.flatMap((each) => {
      const source = inStore(sourceOf(each));
      const lighter = inStore(each.models.find((path) => fileWithinRound(path) === LIGHTER_MODEL));
      return each.models.map((file): [string, RecordedModel] => {
        return [`${manifest.id}/${file}`, { sha256: each.step.record.outputs[file] ?? "", source, lighter }];
      });
    }),
  );
}

export function modelsInLiveRecord({ id, rounds }: ManifestV1): Map<string, RecordedModel> {
  const inStore = (path: string | undefined) => (path === undefined ? null : `${id}/${path}`);
  return new Map(
    Object.values(rounds).flatMap(({ stages }) => {
      const made = Object.values(stages).map(({ files }) => {
        const named = (media: string) => Object.keys(files).filter((path) => mediaOf(path) === media);
        return { files, models: named("model"), images: named("image") };
      });
      const pictures = made.flatMap(({ models, images }) =>
        models.length ? [] : images.filter((path) => !isRender(path)),
      );
      return made.flatMap(({ files, models }) => {
        const lighter = inStore(models.find((path) => fileWithinRound(path) === LIGHTER_MODEL));
        const recorded = { source: inStore(frontOf(pictures)), lighter };
        return models.map((path): [string, RecordedModel] => [
          `${id}/${path}`,
          { sha256: files[path] ?? "", ...recorded },
        ]);
      });
    }),
  );
}

export const previewOfVersion = (asset: string, { steps }: AssetVersion): string | null =>
  previewOf(
    resultsOf(
      asset,
      steps.filter(({ kept }) => !kept),
    ),
  );
