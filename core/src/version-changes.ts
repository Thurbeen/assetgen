import type { StageRecord } from "./documents.ts";
import { modelOf as reportedModel, type ReportedModel } from "./models.ts";
import { canonicalJson } from "./runner/key.ts";
import { stepLabel } from "./runner/titles.ts";
import { type AssetVersion, lastOfEachStage, type VersionStep } from "./versions.ts";

export type SettingChange = { key: string; old?: unknown; new?: unknown };
export type ReleasedModel = { name: string | null; repository: string | null; revision: string | null };
export type RecordedPlace = { place: "this-computer" | "rented"; gpu: string | null };

export type Program = { name: string; version: string; image: string | null };

type OfStep = { step: string; label: string };
export type Change = OfStep &
  (
    | { what: "setting"; key: string; old?: unknown; new?: unknown }
    | { what: "text"; key: string; removed: string; added: string }
    | { what: "model"; old: ReleasedModel; new: ReleasedModel }
    | { what: "place"; old: RecordedPlace; new: RecordedPlace }
    | { what: "input"; names: string[]; count: number }
    | { what: "program"; old: Program; new: Program }
    | { what: "added" }
    | { what: "left out" }
  );

export type Changes = { since: number; recorded: boolean; list: Change[]; more: number };

const MOST_CHANGES = 8;
const LONGEST_VALUE = 80;
const MOST_INPUTS_NAMED = 3;

export const clipped = (text: string, longest = LONGEST_VALUE) =>
  text.length > longest ? `${text.slice(0, longest)}…` : text;

export function settingsOf({ params }: StageRecord): Record<string, unknown> {
  const { redo_comments: _answered, ...settings } = params;
  return settings;
}

export const modelReported = ({ run, provenance }: StageRecord): ReportedModel =>
  run ? (run.model ?? {}) : (reportedModel(provenance.model_revision) ?? {});

export function changedSettings(a: Record<string, unknown>, b: Record<string, unknown>): SettingChange[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const isSame = (key: string) =>
    Object.hasOwn(a, key) && Object.hasOwn(b, key) && canonicalJson(a[key]) === canonicalJson(b[key]);
  return keys
    .filter((key) => !isSame(key))
    .map((key) => ({
      key,
      ...(Object.hasOwn(a, key) ? { old: a[key] } : {}),
      ...(Object.hasOwn(b, key) ? { new: b[key] } : {}),
    }));
}

const sharedStart = (a: string[], b: string[]) => {
  const differs = a.findIndex((word, index) => word !== b[index]);
  return differs < 0 ? a.length : differs;
};

function wordsChanged(old: string, now: string): { removed: string; added: string } {
  const [before, after] = [old.split(" "), now.split(" ")];
  const start = sharedStart(before, after);
  const end = sharedStart(before.slice(start).reverse(), after.slice(start).reverse());
  const between = (words: string[]) => clipped(words.slice(start, words.length - end).join(" "));
  return { removed: between(before), added: between(after) };
}

const isProse = (value: unknown): value is string => typeof value === "string" && value.includes(" ");

const short = (value: unknown): unknown => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > LONGEST_VALUE ? clipped(text) : value;
};

function settingChange(of: OfStep, change: SettingChange): Change {
  if (isProse(change.old) && isProse(change.new))
    return { ...of, what: "text", key: change.key, ...wordsChanged(change.old, change.new) };
  return {
    ...of,
    what: "setting",
    key: change.key,
    ...("old" in change ? { old: short(change.old) } : {}),
    ...("new" in change ? { new: short(change.new) } : {}),
  };
}

function seedChange(a: StageRecord, b: StageRecord): SettingChange[] {
  const [old, now] = [a.provenance.seed, b.provenance.seed];
  return old === null || now === null || old === now ? [] : [{ key: "seed", old, new: now }];
}

const releaseOf = (record: StageRecord): ReleasedModel => {
  const { name = null, repository = null, revision = null } = modelReported(record);
  return { name, repository, revision };
};

const differsWhereBothSay = <Facts extends object>(old: Facts, now: Facts, facts: (keyof Facts)[]) =>
  facts.some((fact) => old[fact] !== null && now[fact] !== null && old[fact] !== now[fact]);

export function recordedPlace({ run }: StageRecord): RecordedPlace | undefined {
  const { place, gpu } = run?.where ?? {};
  return place && { place, gpu: gpu?.name ?? null };
}

const holdsNoSettings = (record: StageRecord) => !record.run && Object.keys(settingsOf(record)).length === 0;

const programOf = ({ tool, image }: StageRecord): Program => ({ name: tool.name, version: tool.version, image });

function inputChange(of: OfStep, a: StageRecord, b: StageRecord, madeAgain: ReadonlySet<string>): Change[] {
  const onlyIn = (one: StageRecord, other: StageRecord) =>
    Object.entries(one.inputs).filter(([name]) => !Object.hasOwn(other.inputs, name));
  const [added, dropped] = [onlyIn(b, a), onlyIn(a, b)];
  const [newlyNamed, noLongerNamed] = [added, dropped].map((inputs) => new Set(inputs.map(([, sha256]) => sha256)));
  const isRenamed = (sha256: string) => newlyNamed?.has(sha256) && noLongerNamed?.has(sha256);
  const replaced = Object.entries(b.inputs).filter(
    ([name, sha256]) => Object.hasOwn(a.inputs, name) && a.inputs[name] !== sha256 && !madeAgain.has(sha256),
  );
  const addedOrDropped = [...added, ...dropped].filter(([, sha256]) => !isRenamed(sha256));
  const names = [...replaced, ...addedOrDropped].map(([name]) => name);
  return names.length ? [{ ...of, what: "input", names: names.slice(0, MOST_INPUTS_NAMED), count: names.length }] : [];
}

function changesOfStep(of: OfStep, a: StageRecord, b: StageRecord, madeAgain: ReadonlySet<string>): Change[] {
  const compared = holdsNoSettings(a) || holdsNoSettings(b) ? [] : changedSettings(settingsOf(a), settingsOf(b));
  const settings = compared.some(({ key }) => key === "seed") ? compared : [...compared, ...seedChange(a, b)];
  const [oldModel, model] = [releaseOf(a), releaseOf(b)];
  const [oldPlace, place] = [recordedPlace(a), recordedPlace(b)];
  const [oldProgram, program] = [programOf(a), programOf(b)];
  return [
    ...settings.map((change) => settingChange(of, change)),
    ...inputChange(of, a, b, madeAgain),
    ...(differsWhereBothSay(oldModel, model, ["name", "repository", "revision"])
      ? [{ ...of, what: "model" as const, old: oldModel, new: model }]
      : []),
    ...(oldPlace && place && differsWhereBothSay(oldPlace, place, ["place", "gpu"])
      ? [{ ...of, what: "place" as const, old: oldPlace, new: place }]
      : []),
    ...(canonicalJson(oldProgram) === canonicalJson(program)
      ? []
      : [{ ...of, what: "program" as const, old: oldProgram, new: program }]),
  ];
}

const named = ({ stage, record }: VersionStep): OfStep => ({
  step: stage,
  label: stepLabel(stage, record.run?.origin),
});

export function changesBetween(old: AssetVersion, now: AssetVersion): Changes {
  const [before, after] = [lastOfEachStage(old.steps), lastOfEachStage(now.steps)];
  const ranAgain = [...after.values()].flatMap((step) => {
    const earlier = before.get(step.stage);
    return earlier && earlier.record !== step.record ? [{ step, earlier }] : [];
  });
  const own = now.steps.filter(({ kept }) => !kept);
  const madeAgain = new Set(own.flatMap(({ record }) => Object.values(record.outputs)));
  const isUnderWay = own.some(({ record }) => record.state === "queued" || record.state === "running");
  const all = [
    ...ranAgain.flatMap(({ step, earlier }) => changesOfStep(named(step), earlier.record, step.record, madeAgain)),
    ...[...after.values()]
      .filter(({ stage }) => !before.has(stage))
      .map((step) => ({ ...named(step), what: "added" as const })),
    ...[...before.values()]
      .filter(({ stage }) => !isUnderWay && !after.has(stage))
      .map((step) => ({ ...named(step), what: "left out" as const })),
  ];
  const isUnknown = ranAgain.some(
    ({ step, earlier }) => holdsNoSettings(step.record) || holdsNoSettings(earlier.record),
  );
  return {
    since: old.number,
    recorded: !isUnknown,
    list: all.slice(0, MOST_CHANGES),
    more: Math.max(0, all.length - MOST_CHANGES),
  };
}
