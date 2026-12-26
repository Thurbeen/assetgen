import type { StageRecord } from "./documents.ts";
import { modelOf as reportedModel, type ReportedModel } from "./models.ts";
import { canonicalJson } from "./runner/key.ts";
import { stepLabel } from "./runner/titles.ts";
import {
  type Difference,
  type Differences,
  drawnFiles,
  type NamedFiles,
  type Pending,
  settingDifferences,
} from "./setting-differences.ts";
import { type AssetVersion, lastOfEachStage, type VersionStep } from "./versions.ts";

export type ReleasedModel = { name: string | null; repository?: string | null; revision: string | null };
export type RecordedPlace = { place: "this-computer" | "rented"; gpu: string | null };

export type Program = { name: string; version: string; image: string | null };

type OfStep = { step: string; label: string };
export type Change = OfStep &
  (
    | Difference
    | { what: "model"; old: ReleasedModel; new: ReleasedModel }
    | { what: "place"; old: RecordedPlace; new: RecordedPlace }
    | { what: "input"; names: string[]; count: number }
    | { what: "program"; old: Program; new: Program }
    | { what: "added" }
    | { what: "left out" }
  );

export type Changes = { since: number; recorded: boolean; list: Change[]; more: number };

const MOST_CHANGES = 8;
const MOST_INPUTS_NAMED = 3;
export const SHORT_REVISION = 7;

export function settingsOf({ params }: StageRecord): Record<string, unknown> {
  const { redo_comments: _answered, ...settings } = params;
  return settings;
}

export const modelReported = ({ run, provenance }: StageRecord): ReportedModel =>
  run ? (run.model ?? {}) : (reportedModel(provenance.model_revision) ?? {});

type SameFiles = (a: StageRecord, b: StageRecord) => NamedFiles;

function drawnInputs(steps: VersionStep[]): Map<string, string> {
  return new Map(
    steps.flatMap(({ stage, record }) =>
      [...drawnFiles(record.params)].map(([file, content]): [string, string] => [`${stage}/${file}`, content]),
    ),
  );
}

export function sameFilesBetween(old: AssetVersion, now: AssetVersion): SameFiles {
  const own = now.steps.filter(({ kept }) => !kept);
  const madeAgain = new Set(own.flatMap(({ record }) => Object.values(record.outputs)));
  const [drawnBefore, drawnNow] = [drawnInputs(old.steps), drawnInputs(own)];
  const stageOf = (name: string) => name.split("/")[0];
  return (a, b) => {
    const isGone = (name: string) => !Object.hasOwn(b.inputs, name) && !drawnNow.has(name);
    const gone = Object.keys(a.inputs).filter(isGone);
    const nameBefore = (name: string) => {
      if (Object.hasOwn(a.inputs, name) || drawnBefore.has(name)) return name;
      const content = drawnNow.get(name);
      const isAlike = ([each, drawn]: [string, string]) => stageOf(each) === stageOf(name) && drawn === content;
      const isOnlyOne = [...drawnBefore].filter(isAlike).length === 1;
      const alike = gone.filter((each) => stageOf(each) === stageOf(name) && drawnBefore.get(each) === content);
      return content !== undefined && isOnlyOne && alike[0] ? alike[0] : name;
    };
    return Object.fromEntries(
      Object.entries(b.inputs).map(([name, sha256]) => {
        const before = madeAgain.has(sha256) ? a.inputs[nameBefore(name)] : undefined;
        return [name, before ?? sha256];
      }),
    );
  };
}

function seedDifference(a: StageRecord, b: StageRecord): Pending[] {
  const [old, now] = [a.provenance.seed, b.provenance.seed];
  return old === null || now === null ? [] : settingDifferences({ seed: old }, { seed: now }, {}, {}).list;
}

const holdsNoSettings = (record: StageRecord) => !record.run && Object.keys(settingsOf(record)).length === 0;

type ChangedSettings = Differences & { recorded: boolean };

export function changedSettings(a: StageRecord, b: StageRecord, sameFiles: SameFiles): ChangedSettings {
  if (holdsNoSettings(a) || holdsNoSettings(b))
    return { recorded: false, list: seedDifference(a, b), files: new Set<string>() };
  const { list, files } = settingDifferences(settingsOf(a), settingsOf(b), a.inputs, sameFiles(a, b));
  const seeds = list.some(({ field }) => field === "seed") ? [] : seedDifference(a, b);
  return { recorded: true, list: [...list, ...seeds], files };
}

const releaseOf = (record: StageRecord): ReleasedModel => {
  const { name = null, repository = null, revision = null } = modelReported(record);
  return { name, repository, revision };
};

function modelsApart(old: ReleasedModel, now: ReleasedModel): { old: ReleasedModel; new: ReleasedModel } {
  const isRepositoryNews = old.repository !== now.repository || !old.name || !now.name;
  const short = ({ name, repository, revision }: ReleasedModel) => ({
    name,
    ...(isRepositoryNews && repository !== undefined ? { repository } : {}),
    revision: revision?.slice(0, SHORT_REVISION) ?? null,
  });
  return { old: short(old), new: short(now) };
}

const differsWhereBothSay = <Facts extends object>(old: Facts, now: Facts, facts: (keyof Facts)[]) =>
  facts.some((fact) => old[fact] !== null && now[fact] !== null && old[fact] !== now[fact]);

export function recordedPlace({ run }: StageRecord): RecordedPlace | undefined {
  const { place, gpu } = run?.where ?? {};
  return place && { place, gpu: gpu?.name ?? null };
}

const programOf = ({ tool, image }: StageRecord): Program => ({ name: tool.name, version: tool.version, image });

function inputChange(of: OfStep, a: NamedFiles, b: NamedFiles, told: ReadonlySet<string>): Change[] {
  const onlyIn = (one: NamedFiles, other: NamedFiles) =>
    Object.entries(one).filter(([name]) => !Object.hasOwn(other, name));
  const [added, dropped] = [onlyIn(b, a), onlyIn(a, b)];
  const [newlyNamed, noLongerNamed] = [added, dropped].map((inputs) => new Set(inputs.map(([, sha256]) => sha256)));
  const isRenamed = (sha256: string) => newlyNamed?.has(sha256) && noLongerNamed?.has(sha256);
  const replaced = Object.entries(b).filter(([name, sha256]) => Object.hasOwn(a, name) && a[name] !== sha256);
  const addedOrDropped = [...added, ...dropped].filter(([, sha256]) => !isRenamed(sha256));
  const names = [...replaced, ...addedOrDropped].map(([name]) => name).filter((name) => !told.has(name));
  return names.length ? [{ ...of, what: "input", names: names.slice(0, MOST_INPUTS_NAMED), count: names.length }] : [];
}

function changesOfStep(of: OfStep, a: StageRecord, b: StageRecord, sameFiles: SameFiles): (() => Change)[] {
  const { list: settings, files } = changedSettings(a, b, sameFiles);
  const [oldModel, model] = [releaseOf(a), releaseOf(b)];
  const [oldPlace, place] = [recordedPlace(a), recordedPlace(b)];
  const [oldProgram, program] = [programOf(a), programOf(b)];
  const others: Change[] = [
    ...inputChange(of, a.inputs, sameFiles(a, b), files),
    ...(differsWhereBothSay(oldModel, model, ["name", "repository", "revision"])
      ? [{ ...of, what: "model" as const, ...modelsApart(oldModel, model) }]
      : []),
    ...(oldPlace && place && differsWhereBothSay(oldPlace, place, ["place", "gpu"])
      ? [{ ...of, what: "place" as const, old: oldPlace, new: place }]
      : []),
    ...(canonicalJson(oldProgram) === canonicalJson(program)
      ? []
      : [{ ...of, what: "program" as const, old: oldProgram, new: program }]),
  ];
  return [
    ...settings.map(({ build }) => () => ({ ...of, ...build() })),
    ...others.map((change) => () => change),
  ];
}

const named = ({ stage, record }: VersionStep): OfStep => ({
  step: stage,
  label: stepLabel(stage, record.run?.origin),
});

function firstOf(all: (() => Change)[], room: number): Change[] {
  const list: Change[] = [];
  let used = 0;
  for (const build of all.slice(0, MOST_CHANGES)) {
    const change = build();
    used += Buffer.byteLength(JSON.stringify(change));
    if (list.length > 0 && used > room) break;
    list.push(change);
  }
  return list;
}

export function changesBetween(old: AssetVersion, now: AssetVersion, room: number): Changes {
  const [before, after] = [lastOfEachStage(old.steps), lastOfEachStage(now.steps)];
  const ranAgain = [...after.values()].flatMap((step) => {
    const earlier = before.get(step.stage);
    return earlier && earlier.record !== step.record ? [{ step, earlier }] : [];
  });
  const own = now.steps.filter(({ kept }) => !kept);
  const sameFiles = sameFilesBetween(old, now);
  const isUnderWay = own.some(({ record }) => record.state === "queued" || record.state === "running");
  const all = [
    ...ranAgain.flatMap(({ step, earlier }) => changesOfStep(named(step), earlier.record, step.record, sameFiles)),
    ...[...after.values()]
      .filter(({ stage }) => !before.has(stage))
      .map((step) => () => ({ ...named(step), what: "added" as const })),
    ...[...before.values()]
      .filter(({ stage }) => !isUnderWay && !after.has(stage))
      .map((step) => () => ({ ...named(step), what: "left out" as const })),
  ];
  const isUnknown = ranAgain.some(
    ({ step, earlier }) => holdsNoSettings(step.record) || holdsNoSettings(earlier.record),
  );
  const list = firstOf(all, room);
  return { since: old.number, recorded: !isUnknown, list, more: all.length - list.length };
}
