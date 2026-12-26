import { keptBy } from "../../core/src/current-version.ts";
import type { Change, Changes, Program, RecordedPlace, ReleasedModel } from "../../core/src/version-changes.ts";
import type { Fault, MadeWith, Why } from "../../core/src/version-line.ts";
import { dayOf } from "../../core/src/runner/titles.ts";
import type { Clip } from "../../core/src/model-clips.ts";
import type { AssetLine, AttachedEntry, PlacedEntry, PlacedTry } from "./asset-line.ts";
import type { MovedSince } from "./line-clips.ts";
import { PRODUCT } from "./step-facts.ts";
import { arrow, costText, gpuText, joined, NOT_RECORDED, orMissing, secondsText } from "./version-lines.ts";

const PLACES = { "this-computer": "this computer", rented: "rented" };
const quoted = (text: string) => `"${text}"`;

const revisionText = (revision: string | null) => `revision ${revision?.slice(0, 7) ?? NOT_RECORDED}`;
const modelName = ({ name, repository }: ReleasedModel) => name ?? repository ?? NOT_RECORDED;

const modelChange = (old: ReleasedModel, now: ReleasedModel) =>
  modelName(old) === modelName(now)
    ? `model: ${arrow(revisionText(old.revision), revisionText(now.revision))}`
    : `model: ${arrow(modelName(old), modelName(now))}`;

const placeChange = (old: RecordedPlace, now: RecordedPlace) =>
  old.place === now.place
    ? `GPU: ${arrow(old.gpu ?? NOT_RECORDED, now.gpu ?? NOT_RECORDED)}`
    : `place: ${arrow(PLACES[old.place], PLACES[now.place])}`;

const programName = ({ name, version }: Program) => `${name} ${version}`;

const programChange = (old: Program, now: Program) =>
  programName(old) === programName(now)
    ? `program: another image of ${programName(now)}`
    : `program: ${arrow(programName(old), programName(now))}`;

function changeText(change: Change): string {
  if ("text" in change) return change.text;
  switch (change.what) {
    case "model":
      return modelChange(change.old, change.new);
    case "place":
      return placeChange(change.old, change.new);
    case "input":
      return `input changed: ${change.names.join(", ")}${change.count > change.names.length ? ` and ${change.count - change.names.length} more` : ""}`;
    case "program":
      return programChange(change.old, change.new);
    case "added":
      return `added ${change.label}`;
    case "left out":
      return `not in this version: ${change.label}`;
  }
}

function changedText({ since, recorded, list, more }: Changes): string {
  if (!list.length) return recorded ? `nothing recorded differs from Version ${since}` : NOT_RECORDED;
  return [
    ...list.map(changeText),
    ...(more ? [`${more} more`] : []),
    ...(recorded ? [] : [`other settings ${NOT_RECORDED}`]),
  ].join("; ");
}

const sourceOf = (why: Why) =>
  why.in === "regenerate"
    ? "regenerate comment"
    : `redo comment${why.on_version === null ? "" : ` on Version ${why.on_version}`}`;

const whyText = (why: Why | null) => (why ? `${quoted(why.said)} (${sourceOf(why)})` : NOT_RECORDED);

const firstLine = (text: string) => text.split("\n")[0];

const faultText = ({ label, state, said }: Fault) => `${label} ${state}${said ? `: ${firstLine(said)}` : ""}`;

const partly = (known: string | null, what: string, missing: number, steps: number) =>
  known !== null && missing > 0 ? `${known}, ${what} ${NOT_RECORDED} for ${missing} of ${steps} steps` : known;

function madeWithText(made: MadeWith): string {
  const { steps } = made;
  const time = made.seconds === null ? null : secondsText(made.seconds);
  const cost = made.cost === null ? null : costText(made.cost);
  return joined(
    ...(made.outside ? [`outside ${PRODUCT}`] : [made.model ?? made.program, revisionText(made.revision)]),
    orMissing("place", made.place && PLACES[made.place]),
    gpuText(made),
    orMissing("time", partly(time, "time", made.steps_without_seconds, steps)),
    orMissing("cost", partly(cost, "cost", made.steps_without_cost, steps)),
  );
}

const clipLength = (seconds: number) =>
  `${seconds.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2, useGrouping: false })} s`;
const clipText = ({ name, seconds }: Clip) => `${name} ${clipLength(seconds)}`;

function movedText({ since, not_read, added, replaced, same, removed }: MovedSince): string {
  const [unread] = not_read;
  if (unread)
    return `clips${unread.version === since ? ` of Version ${since}` : ""} not read${unread.missing ? ": file not on this computer" : ""}`;
  const parts = [
    ["added", added.map(clipText)],
    ["replaced", replaced.map((clip) => `${clip.name} ${arrow(clipLength(clip.old), clipLength(clip.new))}`)],
    ["same", same.map(clipText)],
    ["removed", removed.map(clipText)],
  ] as const;
  const told = parts.filter(([, clips]) => clips.length).map(([what, clips]) => `${what}: ${clips.join(", ")}`);
  return told.join("; ") || "no clips";
}

function tryText(kind: string, { name, path, place, preview, clips }: PlacedTry): string {
  const still = preview !== null && preview !== path ? `  preview ${preview}` : "";
  return `${kind.padEnd(7)}  ${name ? `${name}: ` : ""}${path}${still}${place === "missing" ? "  file not on this computer" : ""}${clips?.length ? `  clips: ${clips.map(clipText).join(", ")}` : ""}`;
}

const resultLines = ({ results }: Pick<PlacedEntry, "results">) =>
  results.flatMap(({ kind, tries, try_count }) => [
    ...tries.map((each) => tryText(kind, each)),
    ...(try_count > tries.length ? [`${try_count - tries.length} more tries`] : []),
  ]);

const indented = (lines: string[]) => lines.map((line) => `     ${line}`);

function attachedLines({ from, version, reason, attached_at, attached_by, made, not_read }: AttachedEntry): string[] {
  const attachedOn = `attached on ${dayOf(attached_at)} by ${attached_by} because ${quoted(reason)}`;
  if (!made)
    return [
      `  Attached  ${from}, Version ${version}, not read: ${not_read}`,
      ...indented([joined(`made as ${from}, Version ${version}`, attachedOn)]),
    ];
  return [
    `  Attached  ${dayOf(made.at).padEnd(6)}  ${made.state}`,
    ...indented([
      joined(`made as ${from}, Version ${version}, on ${dayOf(made.at)}`, attachedOn),
      ...resultLines(made),
      ...(made.made_with ? [`made with: ${madeWithText(made.made_with)}`] : []),
    ]),
  ];
}

function entryLines(entry: PlacedEntry): string[] {
  const why = entry.changed || entry.why ? `why: ${whyText(entry.why)}` : "first version";
  const kept = entry.kept.map(({ label, version }) => `${label} kept from Version ${version}`);
  return [
    `  ${String(entry.version).padEnd(3)}${dayOf(entry.at).padEnd(6)}  ${entry.state}  ${why}`,
    ...[
      ...(entry.changed ? [`changed: ${joined(changedText(entry.changed), ...kept)}`] : []),
      ...entry.moved.map((moved) => `moved: ${moved.tried ? `${moved.tried}: ` : ""}${movedText(moved)}`),
      ...(entry.fault ? [`fault: ${faultText(entry.fault)}${entry.results.length ? "" : " · no result"}`] : []),
      ...resultLines(entry),
      ...(entry.made_with ? [`made with: ${madeWithText(entry.made_with)}`] : []),
    ].map((line) => `     ${line}`),
  ];
}

export function assetLineText({
  asset,
  current,
  kept_version,
  versions,
  attached,
  shown_on,
  attached_not_read,
  sheet,
}: AssetLine & { sheet: string }): string {
  if (!versions.length && !attached.length) return `${asset}: nothing has run for it yet`;
  const attachedAfter = (version: number | null) =>
    attached.filter(({ after }) => after === version).flatMap(attachedLines);
  const newest = versions.at(-1)?.version === current ? "the newest" : "the newest whose steps ended well";
  const whyCurrent = kept_version ? `kept by ${keptBy(kept_version)}` : newest;
  return [
    joined(
      asset,
      `${versions.length} ${versions.length === 1 ? "version" : "versions"}`,
      ...(attached.length ? [`${attached.length} attached`] : []),
      current === null ? "no version has a result" : `current: Version ${current} (${whyCurrent})`,
    ),
    ...(shown_on.length ? [`also shown on ${[...new Set(shown_on.map((each) => each.asset))].join(", ")}`] : []),
    ...(attached_not_read ? [`attached results not read: ${attached_not_read}`] : []),
    ...attachedAfter(null),
    ...versions.flatMap((entry) => [...entryLines(entry), ...attachedAfter(entry.version)]),
    ...(current === null ? [] : [`Sheet of every version: ${sheet}`]),
  ].join("\n");
}
