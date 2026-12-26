import {
  costText,
  dayFormat,
  latestAnswer,
  MADE_OUTSIDE,
  MIB_PER_GB,
  NOT_RECORDED,
  type Read,
  secondsText,
} from "./asset-steps.ts";
import { esc } from "./labels.ts";
import {
  currentUnderRow,
  currentWords,
  forgetTheQuestion,
  keptWords as keptByYou,
  mayBecomeCurrent,
} from "./make-current.ts";
import { MODEL_STILL, type ModelPreview, previewSays } from "./model-preview.ts";
import type { ChipState } from "./states.ts";

type KnownState = "queued" | "running" | "failed" | "stopped" | "redo asked" | "checked" | "approved";
export type Try = {
  name: string | null;
  path: string;
  preview: string | null;
  place: "synced" | "bulk" | "missing";
  small: { address: string; tag: string | null; shows?: ModelPreview["shows"] } | null;
  says?: string;
  clips?: Clip[] | null;
};
type Clip = { name: string; seconds: number };
type Moved = {
  path: string;
  since: number | null;
  tried: string | null;
  not_read: { version: number; missing: boolean }[];
  added: Clip[];
  replaced: { name: string; old: number; new: number }[];
  same: Clip[];
  removed: Clip[];
};
type Result = { kind: "picture" | "model"; step: string; label: string; tries: Try[]; try_count: number };
type Place = { place: "this-computer" | "rented"; gpu: string | null };
type Model = { name: string | null; repository?: string | null; revision: string | null };
type Program = { name: string; version: string };
type WordChange = { what: "words"; added: string[]; removed: string[]; more_added?: number; more_removed?: number };
type SettingChange = { field: string; text: string } & (
  | { what: "value"; old?: unknown; new?: unknown }
  | WordChange
  | { what: "rewritten"; new: string; more?: number }
  | { what: "files" | "entries"; added: number; removed: number }
  | { what: "order" | "spacing" }
);
type Change = { label: string } & (
  | SettingChange
  | { what: "model"; old: Model; new: Model }
  | { what: "place"; old: Place; new: Place }
  | { what: "input"; names: string[]; count: number }
  | { what: "program"; old: Program; new: Program }
  | { what: "added" }
  | { what: "left out" }
);
type Changes = { since: number; recorded: boolean; list: Change[]; more: number };
type MadeWith = {
  program: string;
  model: string | null;
  revision: string | null;
  place: Place["place"] | null;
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
  state: string;
  current: boolean;
  results: Result[];
  preview: string | null;
  kept: { step: string; label: string; version: number }[];
  why: { said: string; in: "regenerate" | "redo"; on_version?: number | null } | null;
  changed: Changes | null;
  moved: Moved[];
  fault: { label: string; state: "failed" | "stopped" | "check not passed"; said: string } | null;
  made_with: MadeWith | null;
};
export type AssetLine = {
  asset: string;
  current: number | null;
  kept_version?: { version: number; kept_at: string; kept_by: string; session?: string };
  versions: LineEntry[];
  attached: AttachedEntry[];
  shown_on: { asset: string; version: number; attached_at: string }[];
  attached_not_read?: string;
};
export type AttachedEntry = {
  from: string;
  version: number;
  reason: string;
  attached_at: string;
  attached_by: string;
  after: number | null;
  made: MadeEntry | null;
  still: string | null;
  not_read?: string;
};
type MadeEntry = Omit<LineEntry, "moved">;

export const keyOf = ({ from, version }: Pick<AttachedEntry, "from" | "version">) => `${from}@${version}`;

const openedLine = latestAnswer<{ line?: AssetLine; problem?: string; isUnanswered?: boolean }>();
export const forgetLine = openedLine.forget;
export const isLineUnanswered = () => openedLine.last()?.isUnanswered === true;
export const lineOf = (asset: string) => openedLine.of(asset)?.line;
export const lineProblem = (asset: string) => openedLine.of(asset)?.problem;
export const loadLine = (asset: string, force: boolean, read: Read) =>
  openedLine.load(
    asset,
    force,
    async () => ({
      line: withDrawnStills(await read<AssetLine>(`/api/asset-versions?asset=${encodeURIComponent(asset)}`)),
    }),
    {},
  );

const isBeingDrawn = ({ small }: Try) =>
  small?.shows === "nothing" ||
  (small?.shows === "picture" && new URL(small.address, location.href).searchParams.has("from"));

const drawnStills = new Map<string, ModelPreview>();
const entriesOfLine = ({ versions, attached }: AssetLine): MadeEntry[] => [
  ...versions,
  ...attached.flatMap(({ made }) => made ?? []),
];
const triesOfLine = (line: AssetLine) =>
  entriesOfLine(line).flatMap(({ results }) => results.flatMap(({ tries }) => tries));

function show(each: Try, { address, tag, shows, says }: ModelPreview) {
  each.small = address === null ? null : { address, tag, shows };
  each.says = says ?? undefined;
}

function withDrawnStills(line: AssetLine): AssetLine {
  for (const each of triesOfLine(line)) {
    const drawn = drawnStills.get(each.path);
    if (drawn && isBeingDrawn(each)) show(each, drawn);
  }
  return line;
}

export function showStillInLine(model: string, preview: ModelPreview) {
  if (preview.shows === "model") drawnStills.set(model, preview);
  else drawnStills.delete(model);
  const line = openedLine.last()?.line;
  for (const each of line ? triesOfLine(line) : []) if (each.path === model) show(each, preview);
}

export function awaitsStill(asset: string): boolean {
  const line = lineOf(asset);
  return line !== undefined && triesOfLine(line).some(isBeingDrawn);
}

const isHere = ({ place }: Try) => place !== "missing";
const triesOf = ({ results }: MadeEntry, kind: Result["kind"]) =>
  results.find((result) => result.kind === kind)?.tries.filter(isHere) ?? [];

export function modelIn(
  { versions }: { versions: MadeEntry[] },
  entry: MadeEntry,
  wanted: (string | null | undefined)[],
) {
  const keptFrom = entry.kept.toReversed().flatMap(({ step, version }) => {
    const maker = versions.find((each) => each.version === version);
    return maker?.results.some((result) => result.kind === "model" && result.step === step) ? [maker] : [];
  });
  const owner = [entry, ...keptFrom].find((each) => triesOf(each, "model").length);
  const tries = owner ? triesOf(owner, "model") : [];
  const named = wanted.flatMap((path) => tries.find((each) => each.path === path) ?? []);
  return named[0] ?? tries.find(({ preview }) => preview !== null && preview === owner?.preview) ?? tries[0];
}

export function pictureIn(entry: MadeEntry, wanted: string | null): string | undefined {
  const tries = triesOf(entry, "picture");
  return (tries.find(({ path }) => path === wanted) ?? tries[0])?.path;
}

const STEP_ENDED = { failed: "failed", stopped: "was stopped", "check not passed": "did not pass its checks" };

const startsLow = (label: string) => `${label.charAt(0).toLowerCase()}${label.slice(1)}`;

export function noResultText({ version, state, fault, results }: MadeEntry): string {
  if (results.length) return `The files of Version ${version} are not on this computer.`;
  if (state === "queued") return `Version ${version} has no result yet. It waits in the queue.`;
  if (state === "running") return `Version ${version} has no result yet. It is running.`;
  const why = fault ? ` The ${startsLow(fault.label)} step ${STEP_ENDED[fault.state]}.` : "";
  return `Version ${version} made no result.${why}`;
}

const CHIP: Record<KnownState, ChipState> = {
  approved: "done",
  checked: "queued",
  queued: "queued",
  running: "running",
  "redo asked": "waiting-for-you",
  stopped: "blocked",
  failed: "failed",
};
const isKnown = (state: string): state is KnownState => Object.hasOwn(CHIP, state);
const plainChip = (state: string) =>
  `<span class="version-state s-${isKnown(state) ? CHIP[state] : "queued"}" title="${esc(state)}">${esc(state)}</span>`;

const monthText = new Intl.DateTimeFormat("en-GB", { month: "short" });
const wholeDay = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });
const listText = new Intl.ListFormat("en-GB");
const dayOf = ({ at }: MadeEntry) => dayFormat.format(new Date(at));
const monthOf = ({ at }: LineEntry) => monthText.format(new Date(at));

const quoted = (text: string) => `“${text}”`;
const arrow = (old: string, now: string) => `${old} → ${now}`;
const missing = (what: string) => `<span class="not-recorded">${what} not recorded</span>`;
const PLACES = { "this-computer": "this computer", rented: "rented" };

function modelWords(old: Model, now: Model): string {
  if (old.name === now.name && old.repository && now.repository && old.repository !== now.repository)
    return `model: ${arrow(old.repository, now.repository)}`;
  const [before, after] = [old, now].map(({ name, repository }) => name ?? repository ?? "not recorded");
  return before === after ? "model: revision changed" : `model: ${arrow(before ?? "", after ?? "")}`;
}

function placeWords(old: Place, now: Place): string {
  if (old.place !== now.place) return `place: ${arrow(PLACES[old.place], PLACES[now.place])}`;
  return `GPU: ${arrow(old.gpu ?? "not recorded", now.gpu ?? "not recorded")}`;
}

function programWords(old: Program, now: Program): string {
  const [before, after] = [old, now].map(({ name, version }) => `${name} ${version}`);
  return before === after ? `program: another image of ${after}` : `program: ${arrow(before ?? "", after ?? "")}`;
}

function inputWords(names: string[], count: number): string {
  const files = names.map((name) => name.split("/").at(-1)).join(", ");
  return `input changed: ${files}${count > names.length ? ` and ${count - names.length} more` : ""}`;
}

function differenceWords(change: Change): string[] {
  if ("text" in change) return [change.text];
  switch (change.what) {
    case "model":
      return [modelWords(change.old, change.new)];
    case "place":
      return [placeWords(change.old, change.new)];
    case "input":
      return [inputWords(change.names, change.count)];
    case "program":
      return [programWords(change.old, change.new)];
    default:
      return [];
  }
}

const clipLength = (seconds: number) =>
  `${seconds.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2, useGrouping: false })} s`;
const clipWords = ({ name, seconds }: Clip) => `${name} ${clipLength(seconds)}`;
const replacedWords = (clip: Moved["replaced"][number]) =>
  `${clip.name} ${arrow(clipLength(clip.old), clipLength(clip.new))}`;

function movedWords({ since, tried, not_read, added, replaced, same, removed }: Moved): string {
  const [unread] = not_read;
  const about = tried ? `${tried}: ` : "";
  if (unread) {
    const whose = unread.version === since ? ` of Version ${since}` : "";
    return `${about}clips${whose} not read${unread.missing ? ": file not on this computer" : ""}`;
  }
  const parts: [string, string[]][] = [
    ["added", added.map(clipWords)],
    ["replaced", replaced.map(replacedWords)],
    ["same", same.map(clipWords)],
    ["removed", removed.map(clipWords)],
  ];
  const told = parts.filter(([, clips]) => clips.length).map(([what, clips]) => `${what}: ${clips.join(", ")}`);
  return `${about}${told.join(" · ") || "no clips"}`;
}

function movedFor(entry: LineEntry, shownFile?: string): Moved | undefined {
  const { moved, preview } = entry;
  const tries = triesOf(entry, "model");
  const opened = tries.find((each) => each.preview !== null && each.preview === preview) ?? tries[0];
  return moved.find(({ path }) => path === shownFile) ?? moved.find(({ path }) => path === opened?.path) ?? moved[0];
}

function shortMoved(entry: LineEntry): string[] {
  const moved = movedFor(entry);
  if (!moved || moved.since === null) return [];
  const { added, replaced, removed } = moved;
  const words = [
    ...added.map((clip) => `+ ${clipWords(clip)}`),
    ...replaced.map(replacedWords),
    ...removed.map(({ name }) => `− ${name}`),
  ];
  return words.length ? [`clips: ${words.join(", ")}`] : [];
}

const labelsOf = (list: Change[], what: Change["what"]) =>
  list.filter((change) => change.what === what).map(({ label }) => startsLow(label));

function addedWords({ results }: LineEntry, { list }: Changes): string[] {
  const tried = new Map(results.map(({ label, try_count }) => [startsLow(label), try_count]));
  const added = labelsOf(list, "added").map((label) => {
    const count = tried.get(label) ?? 1;
    return count > 1 ? `${label}, ${count} tries` : label;
  });
  return added.length ? [`added: ${added.join(", ")}`] : [];
}

const differencesIn = ({ list }: Changes) => [...new Set(list.flatMap(differenceWords))];

function markedRuns(tag: "ins" | "del", runs: string[], more = 0): string[] {
  const sign = tag === "ins" ? "+" : "−";
  const rest = more ? ` and ${more} more` : "";
  return runs.length ? [`<${tag}>${sign} ${runs.map((run) => esc(quoted(run))).join(", ")}${rest}</${tag}>`] : [];
}

function markedWords({ field, added, removed, more_added, more_removed }: SettingChange & WordChange): string {
  return `${esc(field)}: ${[...markedRuns("ins", added, more_added), ...markedRuns("del", removed, more_removed)].join(" ")}`;
}

function markedDifferences({ list }: Changes): string[] {
  const drawn = list.flatMap((change) =>
    change.what === "words" ? [markedWords(change)] : differenceWords(change).map(esc),
  );
  return [...new Set(drawn)].map((words) => `<span class="version-diff">${words}</span>`);
}

function keptWords({ kept }: LineEntry): string[] {
  const versions = [...new Set(kept.map(({ version }) => version))];
  return versions.map((version) => {
    const labels = kept.filter((step) => step.version === version).map(({ label }) => startsLow(label));
    return `${listText.format(labels)} kept from Version ${version}`;
  });
}

function leftOutWords({ list }: Changes): string[] {
  const left = labelsOf(list, "left out");
  return left.length ? [`not in this version: ${left.join(", ")}`] : [];
}

function changedRow(entry: LineEntry, isFirst: boolean): string {
  const { changed } = entry;
  if (!changed) return isFirst ? "first version" : NOT_RECORDED;
  const nothing = changed.recorded
    ? [`nothing recorded differs from Version ${changed.since}`]
    : [changed.list.length ? missing("other settings") : NOT_RECORDED];
  return [
    ...markedDifferences(changed),
    ...addedWords(entry, changed).map(esc),
    ...leftOutWords(changed).map(esc),
    ...(changed.more ? [`${changed.more} more`] : []),
    ...(changed.recorded && changed.list.length ? [] : nothing),
    ...keptWords(entry).map(esc),
  ].join(" · ");
}

function lineWords(entry: LineEntry, isFirst: boolean): string {
  if (entry.why) return quoted(entry.why.said);
  const { changed } = entry;
  if (!changed) return isFirst ? "first version" : "not recorded";
  const own = [...differencesIn(changed), ...addedWords(entry, changed), ...leftOutWords(changed)];
  const [first] = [...own, ...keptWords(entry)];
  if (first && changed.list.length) return first;
  const [moved] = shortMoved(entry);
  if (moved) return moved;
  return changed.recorded ? `nothing recorded differs from Version ${changed.since}` : "not recorded";
}

function whyRow({ why }: LineEntry): string {
  if (!why) return NOT_RECORDED;
  const on = why.on_version ? ` on Version ${why.on_version}` : "";
  const source = why.in === "regenerate" ? "your comment when you regenerated" : `your redo comment${on}`;
  return `${esc(quoted(why.said))}, ${source}`;
}

function placeOf({ place, cpu, gpu, gpu_count, gpu_memory_mib }: MadeWith): string {
  const memory = gpu_memory_mib === null ? "" : `${Math.round(gpu_memory_mib / MIB_PER_GB)} GB`;
  const count = gpu_count !== null && gpu_count > 1 ? `${gpu_count} × ` : "";
  const card = [`${count}${gpu ?? ""}`, memory].filter(Boolean).join(" ");
  const on = cpu ? "CPU" : esc(card) || (place ? missing("GPU") : "");
  return [place ? PLACES[place] : missing("place"), on].filter(Boolean).join(", ");
}

const partly = (what: string, without: number, steps: number) =>
  without ? `, ${missing(what)} for ${without} of ${steps} steps` : "";

export function madeWithRow(made: MadeWith): string {
  const { program, model, revision, outside, steps, seconds, cost } = made;
  const maker =
    model || revision
      ? [model ? esc(model) : missing("model"), revision ? `revision ${esc(revision)}` : missing("revision")].join(", ")
      : esc(program);
  return [
    outside ? MADE_OUTSIDE : maker,
    placeOf(made),
    seconds === null ? missing("time") : `${secondsText(seconds)}${partly("time", made.steps_without_seconds, steps)}`,
    cost === null ? missing("cost") : `${costText(cost)}${partly("cost", made.steps_without_cost, steps)}`,
  ].join(" · ");
}

function faultRow({ fault, made_with }: LineEntry): string {
  if (!fault) return "";
  const said = fault.said.split("\n")[0] || `the ${startsLow(fault.label)} step ${STEP_ENDED[fault.state]}`;
  const after = made_with?.seconds ? ` after ${secondsText(made_with.seconds)}` : "";
  const on = made_with?.place ? ` on ${placeOf(made_with)}` : "";
  const cost = made_with?.cost ? ` · ${costText(made_with.cost)}` : "";
  return `<span class="version-fault">${esc(said)}</span>${after}${on}${cost}`;
}

type Links = {
  version: (version: number) => string | undefined;
  made: (version: number, kind: Result["kind"], path: string) => string;
  attached: (origin: string) => string | undefined;
};
export type RowView = {
  line: AssetLine;
  shown: number;
  shownFile: string | undefined;
  waitsForYou: boolean;
  compareWithCurrent: string | undefined;
  links: Links;
  attached?: { origin: string; reading: string } | undefined;
  beside?: { key: string; pick: (key: string) => string | undefined };
};

const shownKey = ({ shown, attached }: RowView) => attached?.origin ?? String(shown);

const furthest = ({ results }: MadeEntry): Result | undefined => results.at(-1);
const tryCount = (entry: MadeEntry) => furthest(entry)?.try_count ?? 0;
const tryCountText = (entry: MadeEntry) => (tryCount(entry) > 1 ? ` · ${tryCount(entry)} tries` : "");

function triesText(entry: LineEntry, { shownFile, links }: RowView): string {
  const result = furthest(entry);
  if (!result || result.try_count < 2) return "";
  const each = result.tries.map((one, index) => {
    const name = esc(one.name ?? `try ${index + 1}`);
    if (!isHere(one)) return `${name} (file not on this computer)`;
    const mark = one.path === shownFile ? ` aria-current="true"` : "";
    return `<a class="version-try" data-nav href="${esc(links.made(entry.version, result.kind, one.path))}"${mark}>${name}</a>`;
  });
  const rest = result.try_count - result.tries.length;
  return `<span class="version-tries">tries: ${[...each, ...(rest > 0 ? [`${rest} more in Details`] : [])].join(" · ")}</span>`;
}

function readingRows(entry: LineEntry, view: RowView): [string, string, string?][] {
  const isFirst = entry === view.line.versions[0];
  const moved = movedFor(entry, view.shownFile);
  const tries = triesText(entry, view);
  const about = [
    esc(wholeDay.format(new Date(entry.at))),
    `${plainChip(entry.state)}${view.waitsForYou && entry.state === "checked" ? ", waits for your review" : ""}`,
    ...(entry.changed ? [`started from Version ${entry.changed.since}`] : []),
  ].join(" · ");
  const fault = faultRow(entry);
  const showsMadeWith = entry.made_with && (entry.results.length > 0 || !fault);
  return [
    [
      `Version ${entry.version}`,
      `<span class="version-about">${about}${tries ? " · " : ""}</span>${tries}`,
      `version-first${tries ? " has-tries" : ""}`,
    ],
    ...(isKnown(entry.state)
      ? []
      : [["State", esc(entry.state), "version-state-row"] satisfies [string, string, string]]),
    ...(moved ? [["Moved", esc(movedWords(moved))] satisfies [string, string]] : []),
    ["Changed", changedRow(entry, isFirst)],
    ...(isFirst && !entry.why ? [] : [["Why", whyRow(entry)] satisfies [string, string]]),
    ...(fault ? [["Fault", fault] satisfies [string, string]] : []),
    ...(showsMadeWith && entry.made_with
      ? [["Made with", madeWithRow(entry.made_with)] satisfies [string, string]]
      : []),
  ];
}

function readingLine(entry: LineEntry, view: RowView): string {
  const rows = readingRows(entry, view);
  const details = `<button type="button" class="version-link" data-action="asset-details">every step in Details</button>`;
  const drawn = rows.map(([name, value, type = ""], index) => {
    const link = index === rows.length - 1 ? ` · ${details}` : "";
    return `<div${type ? ` class="${type}"` : ""}><dt>${name}</dt><dd>${value}${link}</dd></div>`;
  });
  const compare = view.compareWithCurrent
    ? `<a class="version-link version-compare" data-nav href="${esc(view.compareWithCurrent)}">Compare with current</a>`
    : "";
  const makeCurrent = mayBecomeCurrent(view.line, entry) ? currentUnderRow(entry.version) : "";
  return `<dl class="version-reading">${drawn.join("")}</dl>${makeCurrent}${compare}`;
}

type Filter = { id: string; label: string; has: (entry: MadeEntry) => boolean };
const clipCounts = (entry: MadeEntry) => triesOf(entry, "model").flatMap(({ clips }) => clips?.length ?? []);

function clipCountText(entry: MadeEntry): string {
  const counts = clipCounts(entry);
  const [least, most] = [Math.min(...counts), Math.max(0, ...counts)];
  if (!most) return "";
  return ` · ${least === most ? "" : `${least} to `}${most} ${most === 1 ? "clip" : "clips"}`;
}

const FILTERS: Filter[] = [
  { id: "model", label: "with a model", has: ({ results }) => results.some(({ kind }) => kind === "model") },
  { id: "clips", label: "with clips", has: (entry) => clipCounts(entry).some((count) => count > 0) },
  { id: "approved", label: "approved", has: ({ state }) => state === "approved" },
  { id: "ended", label: "failed or stopped", has: ({ state }) => state === "failed" || state === "stopped" },
];
const LEAST_TO_FILTER = 2;
const FEW_VERSIONS = 8;
let filtered: { asset: string; id: string } | undefined;
const filterOn = (asset: string) =>
  filtered?.asset === asset ? FILTERS.find(({ id }) => id === filtered?.id) : undefined;

function filterButtons({ asset, versions }: AssetLine): string {
  const on = filterOn(asset);
  const offered = FILTERS.map((filter) => ({ ...filter, count: versions.filter(filter.has).length })).filter(
    ({ id, count }) => id === on?.id || (count >= LEAST_TO_FILTER && count < versions.length),
  );
  if (!offered.length) return "";
  const button = (id: string, text: string, isOn: boolean) =>
    `<button type="button" class="version-link" data-versions="filter" data-value="${id}" data-asset="${esc(asset)}" aria-pressed="${isOn}">${text}</button>`;
  const every = [
    button("", `all ${versions.length}`, !on),
    ...offered.map(({ id, label, count }) => button(id, `${label} ${count}`, id === on?.id)),
  ];
  const isKeptOnAPhone = on || versions.length > FEW_VERSIONS;
  return `<span class="version-filters${isKeptOnAPhone ? "" : " is-wide-only"}" role="group" aria-label="Versions to show">Show: ${every.join(" · ")}</span>`;
}

const COUNTED: KnownState[] = ["approved", "failed", "stopped"];

function rowHead(line: AssetLine, showing: number): string {
  const { versions, attached } = line;
  const [first, last] = [versions[0], versions.at(-1)] as [LineEntry, LineEntry];
  const days = dayOf(first) === dayOf(last) ? dayOf(first) : `${dayOf(first)} to ${dayOf(last)}`;
  const counts = COUNTED.map((state) => [versions.filter((entry) => entry.state === state).length, state] as const)
    .filter(([count]) => count)
    .map(([count, state]) => `${count} ${state}`)
    .join(" · ");
  const jump = (where: string, text: string) =>
    `<button type="button" class="version-link" data-versions="jump" data-value="${where}">${text}</button>`;
  const jumps = [
    jump("Home", "‹ oldest"),
    ...(line.current === null ? [] : [jump("current", "current")]),
    jump("End", "newest ›"),
  ];
  return `<div class="version-head"><b>${versions.length} ${versions.length === 1 ? "version" : "versions"}${attached.length ? ` · ${attached.length} attached` : ""}</b><span><span class="is-wide-only">${days}${counts ? " · " : ""}</span>${counts}</span>${showing < versions.length ? `<span role="status">showing ${showing} of ${versions.length}</span>` : ""}${filterButtons(line)}<span class="version-keys is-wide-only"><kbd>P</kbd> older · <kbd>N</kbd> newer · <kbd>Home</kbd> oldest · <kbd>End</kbd> newest · <kbd>C</kbd> compare</span><span class="version-jumps is-wide-only">${jumps.join(" · ")}</span></div>`;
}

function tryToPreview(entry: MadeEntry): Try | undefined {
  const tries = furthest(entry)?.tries ?? [];
  return (
    tries.find(({ preview }) => preview !== null && preview === entry.preview) ??
    tries.find(({ small }) => small !== null) ??
    tries[0]
  );
}

function previewOf(entry: MadeEntry): string {
  const tries = entry.results.flatMap((result) => result.tries);
  const small = tryToPreview(entry)?.small;
  if (small)
    return `<span class="version-preview" data-keep="preview:${esc(`${small.address}:${small.tag}`)}">${small.shows === "nothing" ? "<i>no preview</i>" : ""}<img${small.shows === "model" ? ` class="${MODEL_STILL}"` : ""} alt="" width="160" height="160" decoding="async" data-src="${esc(small.address)}"></span>`;
  const isGone = tries.length > 0 && !tries.some(isHere);
  const says = isGone ? "file not on this computer" : tries.length ? "no preview" : "no result";
  return `<span class="version-preview"><i>${says}</i></span>`;
}

function entryLink(key: string, href: string | undefined, view: RowView): string {
  const { beside } = view;
  const other = beside?.pick(key);
  const isPicked = key === shownKey(view) || key === beside?.key;
  return [
    href === undefined ? ` aria-disabled="true"` : ` data-nav href="${esc(href)}"`,
    other === undefined ? "" : ` data-shift-href="${esc(other)}"`,
    isPicked ? ` aria-current="true"` : "",
  ].join("");
}

function sideOf(key: string, view: RowView): string {
  const { beside } = view;
  if (!beside || (key !== shownKey(view) && key !== beside.key)) return "";
  return `<em>${key === beside.key ? "right" : "left"}</em>`;
}

const isBeside = (key: string, { beside }: RowView) => (key === beside?.key ? " data-beside" : "");

function attachedMarkup(entry: AttachedEntry, view: RowView, isVisible: boolean): string {
  const { from, made } = entry;
  const key = keyOf(entry);
  const preview = made ? previewOf(made) : `<span class="version-preview"><i>not read</i></span>`;
  const day = dayFormat.format(new Date(made?.at ?? entry.attached_at));
  return `<li class="version-entry is-attached" data-key="${esc(key)}" data-origin="${esc(key)}"${isBeside(key, view)}${isVisible ? "" : " hidden"}><a id="attached-${esc(key)}"${entryLink(key, view.links.attached(key), view)} title="${esc(from)}">${preview}<span class="version-node"></span><b>Attached</b><small>${day}${made ? `${tryCountText(made)}${clipCountText(made)}` : ""}</small>${made ? plainChip(made.state) : ""}<small>${esc(from)}</small>${made ? previewSays(tryToPreview(made)) : ""}${sideOf(key, view)}</a></li>`;
}

function entryMarkup(entry: LineEntry, view: RowView, { month, isVisible }: { month: string; isVisible: boolean }) {
  const { version, state, current } = entry;
  const words = esc(lineWords(entry, entry === view.line.versions[0]));
  const key = String(version);
  return `<li class="version-entry${current ? " is-current" : ""}" data-key="${key}" data-version="${version}"${isBeside(key, view)}${isVisible ? "" : " hidden"}><a id="version-${version}"${entryLink(key, view.links.version(version), view)} title="${words}">${previewOf(entry)}<span class="version-node">${month ? `<span class="version-month">${month}</span>` : ""}</span><b>Version ${version}</b><small>${dayOf(entry)}${tryCountText(entry)}${clipCountText(entry)}</small>${plainChip(state)}<small>${words}</small>${previewSays(tryToPreview(entry))}${current ? "<em>current</em>" : ""}${sideOf(key, view)}</a></li>`;
}

function monthMarks(entries: LineEntry[]): Map<LineEntry, string> {
  const starts = entries.filter((entry, index) => {
    const before = entries[index - 1];
    return !before || monthOf(before) !== monthOf(entry);
  });
  return new Map(starts.length > 1 ? starts.map((entry) => [entry, monthOf(entry)]) : []);
}

const PICKS_A_PAIR = `<div class="version-head"><span>Pick the left with a click, the right with <kbd>Shift</kbd> and a click. <kbd>P</kbd> <kbd>N</kbd> move the left one.</span></div>`;

export function versionRow(view: RowView): string {
  const { line, shown } = view;
  const entry = line.versions.find(({ version }) => version === shown);
  if (line.versions.length + line.attached.length < 2 || !entry) return "";
  const isOffered = (!view.beside && filterOn(line.asset)?.has) || (() => true);
  const attachedAfter = (version: number | null) =>
    line.attached
      .filter(({ after }) => after === version)
      .map((each) => attachedMarkup(each, view, each.made === null || isOffered(each.made)));
  const visible = line.versions.filter(isOffered);
  const months = monthMarks(visible);
  const entries = line.versions.flatMap((each) => [
    entryMarkup(each, view, { month: months.get(each) ?? "", isVisible: visible.includes(each) }),
    ...attachedAfter(each.version),
  ]);
  const under = view.attached?.reading ?? `${currentWords(line, entry, view.waitsForYou)}${readingLine(entry, view)}`;
  return `<section class="version-row" aria-label="Versions of the asset" data-asset="${esc(line.asset)}" data-shown="${esc(shownKey(view))}" data-current="${line.current ?? ""}">${view.beside ? PICKS_A_PAIR : rowHead(line, visible.length)}<ol class="version-list" data-keep-scroll="versions:${esc(line.asset)}"><li class="version-older" hidden><button type="button" class="version-link" data-versions="older"></button></li>${attachedAfter(null).join("")}${entries.join("")}</ol>${view.beside ? "" : under}</section>`;
}

export function versionSays({ versions, current }: AssetLine, version: number): string {
  const entry = versions.find((each) => each.version === version);
  return entry ? ` · ${plainChip(entry.state)}${version === current ? " · current" : ""}` : "";
}

export const attachedSays = ({ made }: AttachedEntry) => (made ? ` · ${plainChip(made.state)}` : "");

export const attachedNow = ({ current }: AssetLine) =>
  `attached result · ${current === null ? "no version has a result" : `Version ${current} is current`}`;

export function versionNow(line: AssetLine, shown: number): string {
  const { versions, current } = line;
  const mark =
    current === null ? "no version has a result" : current === shown ? "current" : `Version ${current} is current`;
  return `Version ${shown} of ${versions.length} · ${mark}${keptByYou(line, shown)}`;
}

const rowOnPage = () => document.querySelector<HTMLElement>(".version-row");
const listIn = (row: HTMLElement) => row.querySelector<HTMLElement>(".version-list");
const visibleIn = (row: HTMLElement) => {
  const passedOver = row.closest(".asset-compare") ? "[hidden], [data-beside], .is-attached" : "[hidden]";
  return [...row.querySelectorAll<HTMLElement>(`.version-entry:not(${passedOver}):has(a[href])`)];
};
const open = (entry: HTMLElement | null | undefined) => entry?.querySelector("a")?.click();

function step(way: 1 | -1) {
  const row = rowOnPage();
  if (!row) return;
  const every = [...row.querySelectorAll<HTMLElement>(".version-entry")];
  const shownAt = every.findIndex(({ dataset }) => dataset.key === row.dataset.shown);
  const isBefore = (entry: HTMLElement) => every.indexOf(entry) < shownAt;
  const isAfter = (entry: HTMLElement) => every.indexOf(entry) > shownAt;
  open(way === 1 ? visibleIn(row).find(isAfter) : visibleIn(row).findLast(isBefore));
}

function jump(where: string) {
  const row = rowOnPage();
  if (!row) return;
  if (where === "current") return open(row.querySelector<HTMLElement>(".version-entry.is-current"));
  open(visibleIn(row).at(where === "Home" ? 0 : -1));
}

export const versionKeys = (): Record<string, () => void> =>
  rowOnPage() ? { p: () => step(-1), n: () => step(1), Home: () => jump("Home"), End: () => jump("End") } : {};

const ONE_MORE_ENTRY = "0px 118px";
let previews: IntersectionObserver | undefined;

function askForPreviewsInView(list: HTMLElement) {
  previews?.disconnect();
  previews = new IntersectionObserver(
    (seen, observer) => {
      for (const { isIntersecting, target } of seen) {
        if (!isIntersecting || !(target instanceof HTMLImageElement)) continue;
        target.src = target.dataset.src ?? "";
        observer.unobserve(target);
      }
    },
    { root: list, rootMargin: ONE_MORE_ENTRY },
  );
  for (const picture of list.querySelectorAll("img[data-src]:not([src])")) previews.observe(picture);
}

const OLDER_WIDTH = 64;

function tellOlder(list: HTMLElement) {
  const older = list.querySelector<HTMLElement>(".version-older");
  const button = older?.querySelector("button");
  if (!older || !button) return;
  const edge = list.scrollLeft + OLDER_WIDTH;
  const entries = [...list.querySelectorAll<HTMLElement>(".version-entry:not([hidden])")];
  const covered = list.scrollLeft > 0 ? entries.filter((e) => e.offsetLeft + e.offsetWidth / 2 < edge).length : 0;
  older.hidden = covered === 0;
  button.textContent = `‹ ${covered} older`;
}

const fitRow = (row: HTMLElement, list: HTMLElement) => {
  row.classList.toggle("is-long", list.scrollWidth > list.clientWidth);
  tellOlder(list);
};

let placedAt: { asset: string | undefined; shown: string | undefined } | undefined;

function bringIntoView(row: HTMLElement, list: HTMLElement) {
  const { asset, shown } = row.dataset;
  const entry = [...list.querySelectorAll<HTMLElement>(".version-entry")].find(({ dataset }) => dataset.key === shown);
  if (!entry || (placedAt?.asset === asset && placedAt?.shown === shown)) return;
  const [left, right] = [entry.offsetLeft, entry.offsetLeft + entry.offsetWidth];
  const isInView = left >= list.scrollLeft + OLDER_WIDTH && right <= list.scrollLeft + list.clientWidth;
  if (placedAt?.asset !== asset || !isInView) list.scrollLeft = left - (list.clientWidth - entry.offsetWidth) / 2;
  placedAt = { asset, shown };
}

export function settleVersionRow() {
  const row = rowOnPage();
  const list = row && listIn(row);
  if (!row?.querySelector("#current-question")) forgetTheQuestion();
  if (!row || !list) {
    previews?.disconnect();
    placedAt = undefined;
    return;
  }
  if (list.clientWidth === 0) placedAt = undefined;
  else bringIntoView(row, list);
  fitRow(row, list);
  askForPreviewsInView(list);
}

export function initVersionRow(render: () => void) {
  document.addEventListener("click", ({ target }) => {
    const pressed = target instanceof Element ? target.closest<HTMLElement>("[data-versions]") : null;
    if (!pressed) return;
    const { versions, value = "", asset = "" } = pressed.dataset;
    if (versions === "jump") return jump(value);
    if (versions === "older") return pressed.closest(".version-list")?.scrollBy({ left: -window.innerWidth / 2 });
    filtered = value ? { asset, id: value } : undefined;
    placedAt = undefined;
    render();
  });
  document.addEventListener(
    "scroll",
    ({ target }) => {
      if (target instanceof HTMLElement && target.matches(".version-list")) tellOlder(target);
    },
    { capture: true, passive: true },
  );
  window.addEventListener("resize", settleVersionRow);
}
