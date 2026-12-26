import { esc, NEXT_ON_OTHERS } from "./labels.ts";
import { type ChipState, stateChip } from "./states.ts";

export type VersionHeading = {
  version: number;
  title: string;
  at: string;
  comment: string | null;
  started_from: number | null;
  totals: { steps: number; seconds: number; cost: number; without_seconds: number; without_cost: number };
};

export type RecordedFile = {
  name: string;
  path: string;
  sha256: string;
  media: "image" | "model" | "other";
  place: "synced" | "bulk" | "missing";
};

export type StepFacts = {
  step: string;
  label: string;
  state: string;
  kept: { version: number; round: string } | null;
  round: string;
  comment: string | null;
  files: RecordedFile[];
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
  started_by: { kind: "person" | "agent"; name: string } | null;
  batch: { name: string; title: string } | null;
  made_outside: { with: string | null; licence: string | null } | null;
  error: string | null;
};

export type HeldStep = { version: number; step: string; round: string; kept: boolean; batch: string | null };

type AssetStepsReport = {
  asset: string;
  versions: VersionHeading[];
  held: HeldStep[];
  version: number | null;
  steps: StepFacts[];
};

type Change<Value> = { old: Value; new: Value };
type ComparedStep = Omit<StepFacts, "settings">;
type StepPair = {
  step: string;
  label: string;
  a: ComparedStep | null;
  b: ComparedStep | null;
  same_record: boolean;
  same_settings: boolean | null;
  changed: {
    settings: { text: string }[];
    model: Change<StepFacts["model"]> | null;
    place: Change<StepFacts["where"]> | null;
    seconds: Change<number | null> | null;
    cost: Change<number | null> | null;
  };
};
type ComparedHeading = VersionHeading & { preview?: string | null; from?: string };
type Comparison = {
  asset: string;
  a: ComparedHeading;
  b: ComparedHeading;
  steps: StepPair[];
  not_compared?: string;
};

export type Read = <Answer>(path: string) => Promise<Answer>;
export type ShownVersion = Pick<VersionHeading, "version" | "at" | "comment" | "started_from">;
export type AssetVersions = {
  asset: string;
  versions: ShownVersion[];
  held: HeldStep[];
  opensOn?: number | null;
  steps: Map<number, StepFacts[]>;
  problem?: string;
};

type Answered = { problem?: string; isUnanswered?: boolean };

export function latestAnswer<Answer extends Answered>() {
  let opened: string | undefined;
  let held: { key: string; answer: Answer } | undefined;
  let turns = 0;
  const of = (key: string) => (key === held?.key ? held.answer : undefined);
  return {
    of,
    last: () => held?.answer,
    forget() {
      opened = undefined;
      held = undefined;
      turns += 1;
    },
    async load(
      key: string,
      force: boolean,
      ask: () => Promise<Answer>,
      unread: Answer,
      isEnough: (known: Answer) => boolean = () => true,
    ) {
      const known = of(key);
      if (key === opened && known && !known.problem && !force && isEnough(known)) return;
      opened = key;
      const turn = ++turns;
      const answer = await ask().catch((error: Error) => ({
        ...(of(key) ?? unread),
        problem: error.message,
        isUnanswered: error instanceof TypeError,
      }));
      if (turn === turns) held = { key, answer };
    },
  };
}

const openedVersions = latestAnswer<AssetVersions>();
export const versionsOfAsset = openedVersions.of;
export const forgetVersions = openedVersions.forget;

type Known = Pick<AssetVersions, "opensOn" | "steps">;

async function readVersions(asset: string, version: number | undefined, known: Known, read: Read) {
  const query = `/api/asset-steps?asset=${encodeURIComponent(asset)}${version === undefined ? "" : `&version=${version}`}`;
  const { versions, held, version: answered, steps } = await read<AssetStepsReport>(query);
  const opensOn = version === undefined ? answered : known.opensOn;
  return { asset, versions, held, opensOn, steps: new Map([...known.steps, [answered ?? 0, steps]]) };
}

let outdatedSteps: Map<number, StepFacts[]> | undefined;

export function loadVersions(asset: string, version: number | undefined, force: boolean, read: Read) {
  const held = openedVersions.of(asset);
  if (force) outdatedSteps = held?.steps;
  const steps = held && held.steps !== outdatedSteps ? held.steps : new Map<number, StepFacts[]>();
  const known = { opensOn: held?.opensOn, steps };
  const readNamed = () => readVersions(asset, version, known, read);
  const readAny = () => readVersions(asset, undefined, known, read);
  return openedVersions.load(
    asset,
    force,
    () => (version === undefined || held?.versions.length ? readNamed() : readNamed().catch(readAny)),
    { asset, versions: [], held: [], steps: new Map() },
    ({ steps }) => version === undefined || steps.has(version),
  );
}

const PAIR = /^([1-9]\d*)-((?:.+@)?[1-9]\d*)$/;
export function sidesOf(pair: string): { left: number; right: string } | undefined {
  const [, left, right] = PAIR.exec(pair) ?? [];
  return left && right ? { left: Number(left), right } : undefined;
}
export const pairText = (a: number | string, b: number | string) => `${a}-${b}`;

const openedComparison = latestAnswer<Answered & { found?: Comparison }>();
export const forgetComparison = openedComparison.forget;
export const isComparisonUnanswered = () => openedComparison.last()?.isUnanswered === true;
const comparisonKey = (asset: string, pair: string) => `${asset}/${pair}`;

async function readComparison(asset: string, pair: string, read: Read) {
  const sides = sidesOf(pair);
  if (!sides) throw new Error("The address does not name two versions to compare.");
  const query = new URLSearchParams({ asset, a: String(sides.left), b: sides.right });
  return { found: await read<Comparison>(`/api/asset-compare?${query}`) };
}

export const loadComparison = (asset: string, pair: string, force: boolean, read: Read) =>
  openedComparison.load(comparisonKey(asset, pair), force, () => readComparison(asset, pair, read), {});

export type Asked = { version: string | null; model: string | null; stage: string | null };

const folderOf = (path: string) => path.split("/").slice(1, 3).join("/");
const holdsFile = (path: string) => (held: HeldStep) => `${held.step}/${held.round}` === folderOf(path);

type Choice = { versions: number[]; current: number | null; held: HeldStep[] };

export function chosenVersion({ versions, current, held }: Choice, { version, model, stage }: Asked) {
  const newestWith = (has: (held: HeldStep) => boolean) => {
    const found = held.filter(has).map((each) => each.version);
    return found.length ? Math.max(...found) : undefined;
  };
  const named = versions.find((each) => String(each) === version);
  const withModel = model === null ? undefined : newestWith(holdsFile(model));
  const withStep = stage === null ? undefined : newestWith(({ step }) => step === stage);
  return named ?? withModel ?? withStep ?? current ?? versions.at(-1);
}

export type Owner = { version: number; batch: string | null };

export function ownerOf({ held }: AssetVersions, path: string): Owner | undefined {
  const isOwn = holdsFile(path);
  return held.find((each) => !each.kept && isOwn(each));
}

export const ownerText = ({ version, batch }: Owner) => [`Version ${version}`, batch].filter(Boolean).join(" · ");

const isHere = ({ place }: RecordedFile) => place !== "missing";
export const picturesOf = ({ files }: ComparedStep) => files.filter((file) => file.media === "image" && isHere(file));
const modelsOf = ({ files }: ComparedStep) => files.filter((file) => file.media === "model" && isHere(file));

const RENDER = /^(still|preview|render)[._]/;
const madeAModel = ({ files }: ComparedStep) => files.some(({ media }) => media === "model");

function stillOfStep(step: ComparedStep): RecordedFile | undefined {
  const pictures = picturesOf(step);
  return madeAModel(step) ? pictures.find(({ name }) => RENDER.test(name)) : pictures[0];
}

export function resultPictures(steps: StepFacts[]): RecordedFile[] {
  const step = steps.findLast((each) => picturesOf(each).length && !modelsOf(each).length);
  return step ? picturesOf(step) : [];
}

export function resultModel(steps: StepFacts[], like: string | undefined): RecordedFile | undefined {
  const models = steps.flatMap((step) => modelsOf(step).map((file) => ({ file, step: step.step })));
  const [stage, name] = like === undefined ? [] : [like.split("/")[1], like.split("/").at(-1)];
  const alike = models.findLast(({ file, step }) => step === stage && file.name === name);
  return (alike ?? models.at(-1))?.file;
}

export type StripStep = { step: string; state: ChipState; reason?: string; round?: string };
export type Station = {
  stage: string;
  label: string;
  round?: string;
  chip?: ChipState;
  reason?: string;
  facts?: StepFacts;
};

const labelOf = (stage: string) => {
  const words = stage.replaceAll(/[-_.]+/g, " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

const DID_NOT_FINISH = ["failed", "stopped"];
const recordedChip = (state: string): ChipState =>
  DID_NOT_FINISH.includes(state) ? "failed" : state === "queued" || state === "running" ? state : "done";

const TO_COME: ChipState[] = ["queued", "running", "blocked"];
const isToCome = ({ state }: StripStep) => TO_COME.includes(state);
const isUnfinished = (now: StripStep) => isToCome(now) || now.state === "waiting-for-you";

function versionOfLiveState({ versions, held }: AssetVersions, now: StripStep): number | undefined {
  const newest = versions.at(-1)?.version;
  const holds = (version: number | undefined, isMade = false) =>
    held.some((each) => each.version === version && each.step === now.step && !(isMade && each.kept));
  if (holds(newest) || isToCome(now)) return newest;
  const made = versions.findLast(({ version }) => holds(version, true))?.version;
  return made === undefined || now.state === "waiting-for-you" ? (made ?? newest) : undefined;
}

function isLiveOn(found: AssetVersions, now: StripStep, version: number | undefined): boolean {
  if (now.round === undefined) return versionOfLiveState(found, now) === version;
  const steps = found.steps.get(version ?? 0) ?? [];
  return steps.some(({ step, round }) => step === now.step && round === now.round);
}

function recordedStation(facts: StepFacts, now: StripStep | undefined): Station {
  const recorded = recordedChip(facts.state);
  const live = now && (recorded !== "failed" || isUnfinished(now)) ? now : undefined;
  const reason = live ? live.reason : (now?.reason ?? facts.error);
  const chip = live?.state ?? recorded;
  return { stage: facts.step, label: facts.label, round: facts.round, chip, facts, ...(reason ? { reason } : {}) };
}

export function stationsOf(
  found: AssetVersions | undefined,
  version: number | undefined,
  strip: StripStep[],
  next: string | undefined,
): Station[] {
  const steps = (version !== undefined && found?.steps.get(version)) || [];
  const live = found ? strip.filter((now) => isLiveOn(found, now, version)) : strip;
  const recorded = steps.map((facts, index) => {
    const isLast = !steps.slice(index + 1).some(({ step }) => step === facts.step);
    return recordedStation(facts, isLast ? live.find(({ step }) => step === facts.step) : undefined);
  });
  const notRecorded = live
    .filter((now) => !steps.some(({ step }) => step === now.step))
    .map(({ step, state, reason }) => ({ stage: step, label: labelOf(step), chip: state, reason }));
  const isNewest = version === found?.versions.at(-1)?.version;
  return [...recorded, ...notRecorded, ...(next && isNewest ? [{ stage: next, label: labelOf(next) }] : [])];
}

const REVISION_LENGTH = 7;
export const MIB_PER_GB = 1024;
const SECONDS_PER_MINUTE = 60;
const LEAST_CENT = 0.01;

export const NOT_RECORDED = `<span class="not-recorded">not recorded</span>`;
const orMissing = (value: string | null | undefined) => (value ? esc(value) : NOT_RECORDED);
const notRecorded = (what: string) => `<span class="not-recorded">${what}: not recorded</span>`;
const orNotRecorded = (what: string, value: string | null | undefined) => (value ? esc(value) : notRecorded(what));
const joined = (...parts: string[]) => parts.join(" · ");

export function secondsText(seconds: number): string {
  if (seconds < SECONDS_PER_MINUTE) return `${Number(seconds.toFixed(1))} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / SECONDS_PER_MINUTE)} min ${String(whole % SECONDS_PER_MINUTE).padStart(2, "0")} s`;
}

export const costText = (cost: number) =>
  cost === 0 ? "nothing billed" : `$${cost.toFixed(cost < LEAST_CENT ? 4 : 2)}`;
const gigabytes = (mib: number) => `${Number((mib / MIB_PER_GB).toFixed(1))} GB`;

function modelLine({ model: { name, repository, revision }, tool }: ComparedStep): string {
  const known = name ?? repository?.split("/").at(-1);
  if (!known && !revision) return esc(`${tool.name} ${tool.version}`);
  return joined(orNotRecorded("model", known), orNotRecorded("revision", revision?.slice(0, REVISION_LENGTH)));
}

function gpuText({ cpu, gpu, gpu_count, gpu_memory_mib }: StepFacts["where"]): string {
  if (cpu) return "CPU";
  if (!gpu) return notRecorded("GPU");
  const count = gpu_count !== null && gpu_count > 1 ? `${gpu_count} × ` : "";
  const memory = gpu_memory_mib === null ? null : `${Math.round(gpu_memory_mib / MIB_PER_GB)} GB`;
  return memory ? esc(`${count}${gpu} ${memory}`) : joined(esc(`${count}${gpu}`), notRecorded("memory"));
}

const PLACE_NAME = { rented: "Rented", "this-computer": "This computer" };

const isWhereKnown = ({ place, cpu, gpu }: StepFacts["where"]) => Boolean(place || cpu || gpu);

function whereLine(where: StepFacts["where"]): string {
  if (!isWhereKnown(where)) return notRecorded("where");
  return joined(orNotRecorded("place", where.place && PLACE_NAME[where.place]), gpuText(where));
}

const ranBeforeRunsWereRecorded = ({ where, started_at, batch }: ComparedStep) => !where.place && !started_at && !batch;

function workerSeconds(step: ComparedStep): number | null {
  const { seconds } = step.metrics;
  return ranBeforeRunsWereRecorded(step) && typeof seconds === "number" ? seconds : null;
}

const secondsOf = (step: ComparedStep) => step.seconds ?? workerSeconds(step);

function timeText(step: ComparedStep): string {
  const seconds = secondsOf(step);
  return orNotRecorded("time", seconds === null ? null : secondsText(seconds));
}

const billText = ({ cost }: ComparedStep) => orNotRecorded("cost", cost === null ? null : costText(cost));

export const MADE_OUTSIDE = "made outside Thurcast";

export const factLines = (step: ComparedStep): string[] =>
  step.made_outside
    ? [
        MADE_OUTSIDE,
        step.made_outside.with ? `made with ${esc(step.made_outside.with)}` : notRecorded("what made it"),
        orNotRecorded("licence", step.made_outside.licence),
      ]
    : [modelLine(step), whereLine(step.where), joined(timeText(step), billText(step))];

const smallLines = (step: ComparedStep) =>
  factLines(step)
    .map((line) => `<small>${line}</small>`)
    .join("");

export type Drawing = { thumb: (path: string) => string; picture: (path: string) => string; blank: string };

function stepPicture(step: ComparedStep | undefined, { thumb, blank }: Drawing): string {
  const [picture] = step ? picturesOf(step) : [];
  const inside = picture
    ? `<img loading="lazy" decoding="async" width="160" height="160" src="${esc(thumb(picture.path))}" alt="">`
    : `<span class="pic-blank" aria-hidden="true">${blank}</span>`;
  return `<span class="pic">${inside}</span>`;
}

function besideChip({ facts }: Station): string {
  const says = [
    ...(facts?.kept ? [`kept from Version ${facts.kept.version}`] : []),
    ...(facts?.state === "redo" ? ["you asked to redo it"] : []),
  ].join(" · ");
  return says ? ` <span class="line-beside">${says}</span>` : "";
}

export const isStation = (a: Station | undefined, b: Station) => a?.stage === b.stage && a.round === b.round;

export function stepLine(
  stations: Station[],
  picked: Station | undefined,
  drawing: Drawing,
  hrefOf: (station: Station) => string,
): string {
  const rows = stations.map((station) => {
    const { stage, label, chip, reason, facts } = station;
    const says = chip
      ? `${stateChip(chip, reason ? { reason } : {})}${besideChip(station)}`
      : `<small>${NEXT_ON_OTHERS}</small>`;
    const inside = `<span class="line-node" aria-hidden="true"></span>${stepPicture(facts, drawing)}<span class="line-says"><b>${esc(label)}</b><span class="line-state">${says}</span>${facts ? smallLines(facts) : ""}</span>`;
    return chip
      ? `<li><a class="line-step" data-nav data-stage="${esc(stage)}" href="${esc(hrefOf(station))}"${isStation(picked, station) ? ` aria-current="step"` : ""}>${inside}</a></li>`
      : `<li><span class="line-step is-next" data-stage="${esc(stage)}">${inside}</span></li>`;
  });
  return `<ol class="step-line">${rows.join("")}</ol>`;
}

export function valueText(value: unknown): string {
  if (value === undefined) return "not set";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function settingsList({ settings }: StepFacts): string {
  const rows = Object.entries(settings).map(
    ([key, value]) => `<li><span class="mono">${esc(key)}</span> ${esc(valueText(value))}</li>`,
  );
  return rows.length ? `<ul class="made-settings">${rows.join("")}</ul>` : "none";
}

function modelInFull(step: StepFacts): string {
  const { name, repository, revision } = step.model;
  if (!name && !repository && !revision) return modelLine(step);
  const pinned =
    repository && revision
      ? `<span class="mono">${esc(`${repository}@${revision}`)}</span>`
      : joined(orNotRecorded("repository", repository), orNotRecorded("revision", revision));
  return name ? joined(esc(name), pinned) : pinned;
}

function memoryUsed({ metrics, where }: StepFacts): string[] {
  if (where.cpu) return [];
  const mib = metrics.peak_vram_mib ?? metrics.peak_gpu_memory_mib;
  if (typeof mib === "number") return [`used ${gigabytes(mib)}`];
  if (typeof metrics.peak_vram_gib === "number") return [`used ${metrics.peak_vram_gib} GB`];
  return isWhereKnown(where) ? [notRecorded("memory used")] : [];
}

function whereInFull(step: StepFacts): string {
  const { machine, provider } = step.where;
  const rented =
    step.where.place === "rented" ? [orNotRecorded("machine", machine), ...(provider ? [esc(provider)] : [])] : [];
  const place = isWhereKnown(step.where) ? whereLine(step.where) : NOT_RECORDED;
  return joined(place, ...rented, ...memoryUsed(step));
}

export type CostBasis = { price_per_hour?: number; basis?: string } | undefined;

function costInFull(step: StepFacts, cost: CostBasis): string {
  const price = cost?.price_per_hour ? `at $${cost.price_per_hour.toFixed(2)} an hour` : "";
  const basis = [cost?.basis, price].filter(Boolean).join(", ");
  if (step.cost === null) return NOT_RECORDED;
  return step.cost && basis ? `${costText(step.cost)}: ${esc(basis)}` : costText(step.cost);
}

function startedText({ started_at, started_by, batch }: StepFacts): string {
  const at = started_at && new Date(started_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const isNamedAgent = started_by?.kind === "agent" && !/\bagent\b/i.test(started_by.name);
  const by = started_by && `by ${isNamedAgent ? "agent " : ""}${started_by.name}`;
  if (!at && !by && !batch) return NOT_RECORDED;
  return joined(orNotRecorded("when", at), orNotRecorded("by whom", by), ...(batch ? [esc(batch.title)] : []));
}

const FIRST_FILES = 6;

function filesText({ files }: StepFacts): string {
  if (files.length > FIRST_FILES) return `${files.length} files`;
  return files.map(({ name }) => name).join(", ") || "no file";
}

type FileFold = { key: string; isOpen: boolean };

export function fileList(rows: string[], { key, isOpen }: FileFold): string {
  const list = (some: string[]) => `<ul class="stage-files">${some.map((row) => `<li>${row}</li>`).join("")}</ul>`;
  const more = rows.slice(FIRST_FILES);
  if (!more.length) return list(rows);
  return `${list(rows.slice(0, FIRST_FILES))}<details class="fold more-files" data-keep-open="${esc(key)}"${isOpen ? " open" : ""}><summary>${more.length} more of ${rows.length} files</summary>${list(more)}</details>`;
}

export function whatMadeIt(step: StepFacts, cost: CostBasis): string {
  const outside = step.made_outside;
  const seconds = secondsOf(step);
  const isWorkOnly = step.seconds === null && seconds !== null;
  const time = `${orMissing(seconds === null ? null : secondsText(seconds))}${isWorkOnly ? " of work, as its worker counted" : ""}`;
  const rows: [string, string][] = [
    ["Did", esc(`${step.label}: ${filesText(step)}`)],
    ...(outside
      ? ([
          ["Made", MADE_OUTSIDE],
          ["Made with", orMissing(outside.with)],
        ] satisfies [string, string][])
      : ([["Model", modelInFull(step)]] satisfies [string, string][])),
    ["Licence", orMissing(outside ? outside.licence : step.model.licence)],
    ["Settings", outside ? NOT_RECORDED : settingsList(step)],
    ["Seed", orMissing(step.seed === null ? null : String(step.seed))],
    ...(outside
      ? []
      : ([
          ["Where", whereInFull(step)],
          ["Time", time],
          ["Cost", costInFull(step, cost)],
        ] satisfies [string, string][])),
    [outside ? "Added" : "Started", startedText(step)],
    ...(step.comment ? ([["Answers the comment", esc(step.comment)]] satisfies [string, string][]) : []),
  ];
  return `<h3>${esc(step.label)} · what made it</h3><dl class="made-it">${rows.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join("")}</dl>`;
}

export const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const dayOf = ({ at }: ShownVersion) => dayFormat.format(new Date(at));

const versionName = (heading: ShownVersion) =>
  `<b>Version ${heading.version}</b> <span class="version-day">${dayOf(heading)}</span>`;

export const versionInFull = (heading: ShownVersion) =>
  `<p class="version-full">${versionName(heading)}${heading.comment ? ` <q>${esc(heading.comment)}</q>` : ""}</p>`;

export function pairToCompare(versions: ShownVersion[], shown: ShownVersion | undefined): string | undefined {
  if (versions.length < 2 || !shown) return undefined;
  const at = versions.indexOf(shown);
  const from = versions.find(({ version }) => version === shown.started_from) ?? versions[at - 1];
  if (from) return pairText(from.version, shown.version);
  return versions[at + 1] && pairText(shown.version, (versions[at + 1] as ShownVersion).version);
}

const arrow = (old: string, now: string) => `${old} → ${now}`;
const diff = (line: string) => `<small class="diff">${line}</small>`;

function differences(a: ComparedStep, b: ComparedStep, { changed, same_settings }: StepPair): string {
  if (a.made_outside || b.made_outside) return smallLines(b);
  const oldToNew = (old: string, now: string) => (old === now ? `<small>${now}</small>` : diff(arrow(old, now)));
  const settings = changed.settings.map(({ text }) => diff(esc(text)));
  return [
    same_settings ? `<small class="same">same settings</small>` : "",
    same_settings === null ? `<small class="not-recorded">settings not recorded</small>` : "",
    ...settings,
    changed.model ? oldToNew(modelLine(a), modelLine(b)) : "",
    changed.place ? oldToNew(whereLine(a.where), whereLine(b.where)) : "",
    oldToNew(timeText(a), timeText(b)),
    oldToNew(billText(a), billText(b)),
  ].join("");
}

function pairRow(pair: StepPair, versions: [number, number], drawing: Drawing): string {
  const { a, b, label, same_record } = pair;
  const cell = (step: ComparedStep, says: string) =>
    `<div class="compare-cell">${stepPicture(step, drawing)}<div>${says}</div></div>`;
  const absent = (version: number) => `<div class="compare-cell"><small>not in Version ${version}</small></div>`;
  const cells =
    a && b && same_record
      ? cell(
          b,
          `<small class="same">kept from Version ${(b.kept ?? a.kept)?.version ?? versions[0]}</small>${smallLines(b)}`,
        )
      : `${a ? cell(a, smallLines(a)) : absent(versions[0])}${b ? cell(b, a ? differences(a, b, pair) : smallLines(b)) : absent(versions[1])}`;
  return `<section class="compare-step${same_record ? " is-kept" : ""}" data-step="${esc(pair.step)}"><h3>${esc(label)}</h3>${cells}</section>`;
}

function totalsText({ totals }: VersionHeading): string {
  const { steps, seconds, cost, without_seconds, without_cost } = totals;
  const total = (what: string, missing: number, known: string) =>
    missing === 0
      ? known
      : `${missing === steps ? "" : `${known}, `}<span class="not-recorded">${what} not recorded for ${missing} of ${steps} steps</span>`;
  return joined(total("time", without_seconds, secondsText(seconds)), total("cost", without_cost, costText(cost)));
}

type ComparisonParts = {
  open: (key: string) => string;
  versions: ShownVersion[];
  attached: string[];
  says: (key: string) => string;
  model: (key: string) => string | undefined;
  slot: (model: string, key: string) => string;
  row: (left: number, right: string) => string;
};

const comparedKey = ({ from, version }: ComparedHeading) => (from ? `${from}@${version}` : String(version));

function versionPicker(side: "a" | "b", pair: string, { versions, attached }: ComparisonParts): string {
  if (versions.length + attached.length < 3) return "";
  const { left, right } = sidesOf(pair) ?? {};
  const [picked, other] = side === "a" ? [String(left), right] : [right, String(left)];
  const attachedOffered = [...new Set([...attached, ...(right?.includes("@") ? [right] : [])])];
  const offered = [
    ...versions.map(({ version }) => [String(version), `Version ${version}`] as const),
    ...(side === "b" ? attachedOffered : []).map(
      (key) => [key, `Attached: ${key.replace("@", ", Version ")}`] as const,
    ),
  ];
  const options = offered.map(([key, name]) => {
    const mark = key === picked ? " selected" : key === other ? " disabled" : "";
    return `<option value="${esc(key)}"${mark}>${esc(name)}</option>`;
  });
  return `<select id="compare-${side}" aria-label="${side === "a" ? "First" : "Second"} version to compare">${options.join("")}</select>`;
}

export function comparisonView(asset: string, pair: string, drawing: Drawing, parts: ComparisonParts): string {
  const { open, says, model, slot, row } = parts;
  const last = openedComparison.last();
  const shown = openedComparison.of(comparisonKey(asset, pair)) ?? (last?.found?.asset === asset ? last : undefined);
  const { found, problem } = shown ?? {};
  if (problem && !found) return `<div class="empty" role="alert"><p>${esc(problem)}</p></div>`;
  if (!found) return `<p class="muted" role="status">Loading the two versions…</p>`;
  const picked = sidesOf(pair);
  const [left, right] = [model(comparedKey(found.a)), model(comparedKey(found.b))];
  const models = left && right ? { a: left, b: right } : undefined;
  const stillOf = (side: "a" | "b", name: string) => {
    const steps = found.steps.flatMap((each) => each[side] ?? []);
    const preview = steps.flatMap(picturesOf).find(({ path }) => path === found[side].preview);
    const picture = preview ?? steps.flatMap((step) => stillOfStep(step) ?? []).at(-1);
    const shown = picture
      ? `<img decoding="async" width="640" height="640" src="${esc(drawing.picture(picture.path))}" alt="${name}">`
      : `<span class="pic-blank" aria-hidden="true">${drawing.blank}</span>`;
    return `<div class="compare-picture">${shown}</div>`;
  };
  const result = (side: "a" | "b") => {
    const heading = found[side];
    const { from, version } = heading;
    const key = comparedKey(heading);
    const name = from === undefined ? `Version ${version}` : `Attached: ${esc(from)}, Version ${version}`;
    const title =
      from === undefined
        ? versionName(heading)
        : `<b>Attached</b> <span class="version-day">${esc(from)}, Version ${version} · ${dayOf(heading)}</span>`;
    const shown = models ? slot(models[side], key) : stillOf(side, name);
    const comment = heading.comment ? `<q class="version-full">${esc(heading.comment)}</q>` : "";
    return `<section class="compare-result" aria-label="${name}"><h3>${title}<span class="version-day">${says(key)}</span></h3>${shown}${comment}<small>${totalsText(heading)}</small><div class="compare-acts">${versionPicker(side, pair, parts)}<a class="btn ghost" data-nav href="${esc(open(key))}">Open ${from === undefined ? name : "attached result"}</a></div></section>`;
  };
  const camera = models ? `<p class="note compare-camera">One camera: turn or zoom either side, both follow.</p>` : "";
  const steps = found.not_compared
    ? `<p class="note">The steps are not compared: ${esc(found.not_compared)}.</p>`
    : found.steps.map((each) => pairRow(each, [found.a.version, found.b.version], drawing)).join("");
  const notice = problem ? `<p class="note" role="alert">${esc(problem)}</p>` : "";
  return `${notice}<div class="compare-results">${result("a")}${result("b")}</div>${camera}${picked ? row(picked.left, picked.right) : ""}${steps}`;
}
