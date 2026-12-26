import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  fsyncSync,
  globSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileIn } from "../../core/src/bulk.ts";
import { promisify } from "node:util";
import { clipsOfModel } from "../../core/src/model-clips.ts";
import { type DrawnAs, drawnAs } from "../../core/src/references/create.ts";
import { type ProjectConfig, type ViewChecklist, viewChecklist, viewsOf } from "../../core/src/project/index.ts";
import { ContractError } from "../../core/src/contract.ts";
import { keptSteps, keptVersion } from "../../core/src/current-version.ts";
import { isAFleetTask } from "../../core/src/said.ts";
import { readingManifestsOnce, readManifestDocument } from "../../core/src/store.ts";
import type { Config, Notify } from "./config.ts";
import { coverageRows, readJson, records, rigPoseViewOfFile, strings, VIEW_ORDER, viewOfFile } from "./monitor.ts";

const run = promisify(execFile);
const CLOSED = new Set(["closed", "accepted"]);
const NOTIFY_TIMEOUT_MS = 15_000;
const ANY_VIEW = "*";

export type Finding = {
  id: string;
  asset: string;
  kind?: string;
  view?: string;
  round?: string;
  file?: string;
  severity?: string;
  status?: string;
  pass?: number;
  what?: string;
  fix?: string;
  queued_as?: string;
};

type ManifestAsset = { id: string; views?: string[]; description?: string };
type ManifestEntry = { name: string; round: string; asset: ManifestAsset };

function manifestEntries(config: Config): ManifestEntry[] {
  const dir = config.progress.manifests;
  if (!dir) return [];
  return globSync("*.json", { cwd: dir })
    .sort()
    .flatMap((file) => {
      const manifest = readJson<{ round?: unknown; assets?: unknown } | null>(join(dir, file), null);
      const name = basename(file, ".json");
      const round = typeof manifest?.round === "string" ? manifest.round : name;
      return records<ManifestAsset>(manifest?.assets, ["id"]).map((asset) => ({
        name,
        round,
        asset: { ...asset, views: strings(asset.views) },
      }));
    });
}

function existing(config: Config, relativePath: unknown): string | undefined {
  return typeof relativePath === "string" && existsSync(fileIn(config.store, relativePath)) ? relativePath : undefined;
}

function redrawOf(config: Config, finding: Finding, entries: ManifestEntry[]) {
  const queued = finding.queued_as;
  if (!queued) return undefined;
  const matches = entries.filter(
    (e) => e.asset.id === finding.asset && [e.name, e.round].some((n) => n === queued || n.startsWith(`${queued}-`)),
  );
  if (!matches.length) return { round: queued };
  const view = finding.view ?? "front";
  const best = matches.find((m) => view === "front" || m.asset.views?.includes(view)) ?? matches[0];
  const work = join(best.asset.id, "work", best.round);
  const recorded = readJson<{ prompt?: string }>(join(config.store, work, "asset.json"), {}).prompt;
  return {
    round: best.round,
    prompt: recorded ?? best.asset.description,
    promptSource: recorded ? `${work}/asset.json` : `${best.name}.json`,
    image: existing(config, join(work, view === "front" ? "concept.png" : `concept_${view}.png`)),
  };
}

const findingList = (config: Config) => records<Finding>(readJson<unknown>(config.qa.findings, null), ["asset"]);

export function findings(config: Config) {
  if (!config.qa.findings) return { configured: false, items: [] };
  const entries = manifestEntries(config);
  const items = findingList(config)
    .map((finding, index) => ({
      ...finding,
      index,
      open: !CLOSED.has(finding.status ?? ""),
      image: existing(config, finding.file),
      redraw: redrawOf(config, finding, entries),
    }))
    .sort((a, b) => Number(b.open) - Number(a.open) || (b.pass ?? 0) - (a.pass ?? 0) || b.index - a.index);
  return { configured: true, items };
}

export type Decision = {
  asset: string;
  round: string;
  views: string[];
  decision: "approved" | "comment";
  comment: string;
  view_comments: Record<string, string>;
  at: string;
  notified?: Record<string, boolean>;
  text?: string;
  reopens?: string[];
};

type StageRecord = { files?: Record<string, string>; outputs?: Record<string, string> };
type AssetManifest = { rounds?: Record<string, { stages?: Record<string, StageRecord> }> };

function roundsIn(config: Config, asset: string): NonNullable<AssetManifest["rounds"]> {
  try {
    return (readManifestDocument(config.store, asset) as AssetManifest).rounds ?? {};
  } catch (error) {
    if (error instanceof ContractError) return {};
    throw error;
  }
}

const recordedFiles = (stage: StageRecord) => stage.files ?? stage.outputs ?? {};

function singleViewOf(round: string): string | undefined {
  const suffix = round.slice(round.lastIndexOf("-") + 1);
  return round.includes("-") && VIEW_ORDER.slice(1).includes(suffix as never) ? suffix : undefined;
}

type View = { round: string; path: string; sha: string };

const WHOLE_SUBJECT_FILES = ["concept.png", "final.png"];

function roundCandidates(
  config: Config,
  asset: string,
  round: string,
  files: Record<string, string>,
): Map<string, View> {
  const single = singleViewOf(round);
  const onDisk = Object.keys(files).filter((file) => existsSync(fileIn(config.store, `${asset}/${file}`)));
  const candidates = new Map<string, View>();
  const add = (view: string, file: string) => {
    if (!candidates.has(view)) candidates.set(view, { round, path: `${asset}/${file}`, sha: files[file] || file });
  };
  for (const file of onDisk.filter((f) => basename(f) !== "concept.png")) {
    const view = viewOfFile(basename(file));
    if (view && (!single || view === single)) add(view, file);
  }
  for (const file of onDisk.filter((f) => WHOLE_SUBJECT_FILES.includes(basename(f)))) add(single ?? "front", file);
  return candidates;
}

export function currentViews(
  config: Config,
  asset: string,
  roundSpec: string,
  present: string[],
): Record<string, View> {
  const rounds = roundsIn(config, asset);
  const views: Record<string, View> = {};
  for (const round of roundSpec.split("+")) {
    const files = Object.assign({}, ...Object.values(rounds[round]?.stages ?? {}).map(recordedFiles)) as Record<
      string,
      string
    >;
    const before = new Set(Object.values(views).map((v) => v.sha));
    const candidates = roundCandidates(config, asset, round, files);
    for (const view of VIEW_ORDER) {
      const candidate = candidates.get(view);
      if (candidate && present.includes(view) && !before.has(candidate.sha)) views[view] = candidate;
    }
  }
  return Object.fromEntries(VIEW_ORDER.filter((v) => views[v]).map((v) => [v, views[v]]));
}

const newestPictures = new Map<string, { mark: string; picture: string | undefined }>();

export const forgetNewestPictures = () => newestPictures.clear();

export function newestPicture(config: Config, asset: string): string | undefined {
  const manifest = join(config.store, asset, "manifest.json");
  const mtime = existsSync(manifest) ? statSync(manifest).mtimeMs : -1;
  const mark = `${mtime} ${keptVersion(config.store, asset)?.version ?? "newest"}`;
  const known = newestPictures.get(manifest);
  if (known?.mark === mark) return known.picture;
  const picture = viewsIn(config, asset, keptRounds(config, asset) ?? roundsIn(config, asset))[0]?.path;
  newestPictures.set(manifest, { mark, picture });
  return picture;
}

type Rounds = NonNullable<AssetManifest["rounds"]>;

function keptRounds(config: Config, asset: string): Rounds | undefined {
  const steps = keptSteps(config.store, asset);
  if (!steps) return undefined;
  const isOwn = (round: string) => steps.some((step) => step.round === round && !step.kept);
  return Object.fromEntries(
    Object.entries(roundsIn(config, asset))
      .map(([round, { stages = {} }]): [string, Rounds[string]] => [
        round,
        {
          stages: Object.fromEntries(
            Object.entries(stages).filter(([stage]) =>
              steps.some((step) => step.round === round && step.stage === stage),
            ),
          ),
        },
      ])
      .sort(([a], [b]) => Number(isOwn(a)) - Number(isOwn(b))),
  );
}

function viewsIn(config: Config, asset: string, rounds: Rounds) {
  for (const [round, entry] of Object.entries(rounds).reverse()) {
    const files = Object.assign({}, ...Object.values(entry?.stages ?? {}).map(recordedFiles)) as Record<string, string>;
    const candidates = roundCandidates(config, asset, round, files);
    const views = VIEW_ORDER.flatMap((view) => {
      const found = candidates.get(view);
      return found ? [{ view, path: found.path, round: found.round }] : [];
    });
    if (views.length) return views;
  }
  return [];
}

function modelsIn(config: Config, asset: string, rounds: AssetManifest["rounds"], kept?: Rounds) {
  return Object.entries(rounds ?? {}).flatMap(([round, entry]) =>
    Object.entries(entry?.stages ?? {}).flatMap(([stage, record]) =>
      Object.keys(recordedFiles(record))
        .filter((file) => extname(file) === ".glb" && existsSync(fileIn(config.store, join(asset, file))))
        .map((file) => {
          const path = join(asset, file);
          return {
            round,
            stage,
            name: basename(file),
            path,
            animations: clipsOfModel(fileIn(config.store, path)),
            ...(kept?.[round]?.stages?.[stage] ? { current: true } : {}),
          };
        }),
    ),
  );
}

export function assetTimeline(config: Config, asset: string, queuedKind?: string) {
  const queued = queuedKind === undefined ? undefined : { kind: queuedKind, round: undefined, present: [] };
  const row = coverageRows(config).find((r) => r.id === asset) ?? queued;
  if (!row) return undefined;
  const manifest = roundsIn(config, asset);
  const kept = keptRounds(config, asset);
  const current = kept
    ? viewsIn(config, asset, kept)
    : Object.entries(row.round ? currentViews(config, asset, row.round, row.present) : {}).map(([view, v]) => ({
        view,
        path: v.path,
        round: v.round,
      }));
  const currentPaths = new Set(current.map((v) => v.path));
  const shown = new Set<string>();
  const rounds = Object.entries(manifest).map(([round, entry]) => {
    const files = Object.assign({}, ...Object.values(entry?.stages ?? {}).map(recordedFiles)) as Record<string, string>;
    const candidates = roundCandidates(config, asset, round, files);
    const images = VIEW_ORDER.flatMap((view) => {
      const image = candidates.get(view);
      if (!image || shown.has(image.sha)) return [];
      shown.add(image.sha);
      return [{ view, path: image.path, current: currentPaths.has(image.path) }];
    });
    return {
      round,
      current: images.some((i) => i.current),
      at: Math.max(0, ...images.map((i) => statSync(fileIn(config.store, i.path)).mtimeMs)),
      images,
    };
  });
  return {
    asset,
    kind: row.kind,
    round: row.round,
    ...(kept ? { kept_version: keptVersion(config.store, asset) } : {}),
    current,
    rounds: rounds.filter((r) => r.images.length).reverse(),
    models: modelsIn(config, asset, manifest, kept),
  };
}

function reviewedImages(config: Config): Set<string> {
  const pattern = config.qa.reviewed;
  if (!pattern) return new Set();
  const seen = new Set<string>();
  for (const file of globSync(pattern)) {
    for (const item of records<{ asset: string; view: string; round: string }>(readJson<unknown>(file, null), [
      "asset",
      "view",
      "round",
    ])) {
      seen.add(`${item.asset}|${item.view}|${item.round}`);
    }
  }
  return seen;
}

export function decisions(config: Config): Decision[] {
  return records<Decision>(readJson<{ entries?: unknown } | null>(config.review.decisions, null)?.entries, [
    "asset",
    "round",
    "decision",
  ]);
}

function readDecisionsFile(file: string): { entries: unknown[] } | { error: string } {
  if (!existsSync(file)) return { entries: [] };
  try {
    const entries = (JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown }).entries;
    if (Array.isArray(entries)) return { entries };
  } catch {}
  return {
    error: `${basename(file)} is not a valid decisions file: fix or move it; nothing can be recorded until then`,
  };
}

function decisionsToExtend(file: string): unknown[] {
  const read = readDecisionsFile(file);
  if ("error" in read) throw new Refused(500, read.error);
  return read.entries;
}

export type ReviewItem = {
  asset: string;
  role?: "rig-pose";
  kind?: string;
  round: string;
  views: Record<string, View & { new: boolean; approved: boolean }>;
  newest: number;
  last?: Decision;
  history: Decision[];
  rules?: ViewChecklist;
};

const knowsKind = (config: Config, kind: string): config is Config & { project: ProjectConfig } =>
  config.project !== undefined && Object.hasOwn(config.project.kinds, kind);

function reviewedViews(config: Config, asset: string, kind: string, present: string[]): string[] {
  const only = knowsKind(config, kind)
    ? viewsOf(config.project, { id: asset, kind })
    : (config.review.views[kind] ?? config.review.views[config.kinds[kind] ?? ""]);
  return only ? present.filter((view) => only.includes(view)) : present;
}

function approvedImages(config: Config, asset: string, history: Decision[]): { ever: Set<string>; still: Set<string> } {
  const ever = new Set<string>();
  const still = new Set<string>();
  for (const decision of history) {
    const images = currentViews(config, asset, decision.round, strings(decision.views));
    if (decision.decision === "approved") {
      for (const image of Object.values(images)) {
        ever.add(image.sha);
        still.add(image.sha);
      }
    } else for (const view of strings(decision.reopens)) if (images[view]) still.delete(images[view].sha);
  }
  return { ever, still };
}

const RIG_POSE_ROUND = "rig-pose:";
const isRigPose = (decision: Decision) => decision.round.startsWith(RIG_POSE_ROUND);

const filesOfRound = (entry: { stages?: Record<string, { files?: Record<string, string> }> } | undefined) =>
  Object.assign({}, ...Object.values(entry?.stages ?? {}).map(recordedFiles)) as Record<string, string>;

function rigPoseImages(
  config: Config,
  asset: string,
  conceptRound: string,
  drawnRounds?: string[],
): { round: string; views: Record<string, View> } | undefined {
  const rounds = roundsIn(config, asset);
  const found: Record<string, View> = {};
  for (const [round, entry] of Object.entries(rounds).filter(([name]) => drawnRounds?.includes(name) ?? true))
    for (const [file, sha] of Object.entries(filesOfRound(entry))) {
      const view = rigPoseViewOfFile(basename(file));
      if (view && existsSync(fileIn(config.store, `${asset}/${file}`)))
        found[view] = { round, path: `${asset}/${file}`, sha };
    }
  const shown = VIEW_ORDER.filter((view) => found[view]);
  if (!shown.length) return undefined;
  const views = Object.fromEntries(shown.map((view) => [view, found[view] as View]));
  const drawnIn = [...new Set(Object.values(views).map((view) => view.round))];
  return { round: `${RIG_POSE_ROUND}${conceptRound}:${drawnIn.join("+")}`, views };
}

export function viewsDecided(config: Config, decision: Decision): Record<string, View> {
  const { asset, round } = decision;
  if (!isRigPose(decision)) return currentViews(config, asset, round, strings(decision.views));
  const drawnRounds = round.slice(round.lastIndexOf(":") + 1).split("+");
  return rigPoseImages(config, asset, round, drawnRounds)?.views ?? {};
}

function rigPoseItems(config: Config, history: Map<string, Decision[]>, drawn: Map<string, DrawnAs>): ReviewItem[] {
  return coverageRows(config).flatMap((row) => {
    const images = row.round ? rigPoseImages(config, row.id, row.round) : undefined;
    if (!images) return [];
    const rigHistory = (history.get(row.id) ?? []).filter(isRigPose);
    const last = rigHistory.filter((decision) => decision.round === images.round).at(-1);
    const approved = last?.decision === "approved";
    const item: ReviewItem = {
      asset: row.id,
      role: "rig-pose",
      kind: row.kind,
      round: images.round,
      views: Object.fromEntries(
        Object.entries(images.views).map(([view, image]) => [view, { ...image, new: false, approved }]),
      ),
      newest: Math.max(...Object.values(images.views).map((v) => statSync(fileIn(config.store, v.path)).mtimeMs)),
      ...(last ? { last } : {}),
      history: rigHistory,
      ...(knowsKind(config, row.kind)
        ? { rules: viewChecklist(config.project, { id: row.id, kind: row.kind, ...drawn.get(row.id) }) }
        : {}),
    };
    return [item];
  });
}

export const reviewState = (config: Config) => readingManifestsOnce(() => readReviewState(config));

function readReviewState(config: Config) {
  const reviewed = reviewedImages(config);
  const unresolved = new Set(
    findingList(config)
      .filter((f) => !CLOSED.has(f.status ?? ""))
      .map((f) => `${f.asset}|${f.view ?? ANY_VIEW}|${f.round}`),
  );
  const history = new Map<string, Decision[]>();
  for (const entry of decisions(config)) history.set(entry.asset, [...(history.get(entry.asset) ?? []), entry]);
  const drawn = drawnAs(config.store);
  const rigPose = rigPoseItems(config, history, drawn);
  for (const [asset, entries] of history)
    history.set(
      asset,
      entries.filter((entry) => !isRigPose(entry)),
    );
  const state = {
    toReview: [] as ReviewItem[],
    approved: [] as ReviewItem[],
    commented: [] as ReviewItem[],
    openFindings: [] as ReviewItem[],
    waitingQa: [] as ReviewItem[],
  };
  for (const row of coverageRows(config)) {
    if (!row.round) continue;
    const views = currentViews(config, row.id, row.round, reviewedViews(config, row.id, row.kind, row.present));
    const keys = Object.entries(views).map(([view, v]) => `${row.id}|${view}|${v.round}`);
    const blocked = Object.entries(views).some(
      ([view, v]) =>
        unresolved.has(`${row.id}|${view}|${v.round}`) || unresolved.has(`${row.id}|${ANY_VIEW}|${v.round}`),
    );
    if (!keys.length) continue;
    const assetHistory = history.get(row.id) ?? [];
    const approved = approvedImages(config, row.id, assetHistory);
    const forRound = assetHistory.filter((d) => d.round === row.round);
    const item: ReviewItem = {
      asset: row.id,
      kind: row.kind,
      round: row.round,
      views: Object.fromEntries(
        Object.entries(views).map(([view, v]) => [
          view,
          { ...v, new: approved.ever.size > 0 && !approved.ever.has(v.sha), approved: approved.still.has(v.sha) },
        ]),
      ),
      newest: Math.max(...Object.values(views).map((v) => statSync(fileIn(config.store, v.path)).mtimeMs)),
      last: forRound.at(-1),
      history: assetHistory,
      ...(knowsKind(config, row.kind)
        ? { rules: viewChecklist(config.project, { id: row.id, kind: row.kind, ...drawn.get(row.id) }) }
        : {}),
    };
    const everyImageApproved = Object.values(views).every((v) => approved.still.has(v.sha));
    if (item.last?.decision === "approved" || (!item.last && everyImageApproved))
      state.approved.push({ ...item, last: assetHistory.findLast((d) => d.decision === "approved") });
    else if (item.last) state.commented.push(item);
    else if (blocked) state.openFindings.push(item);
    else if (keys.every((k) => reviewed.has(k))) state.toReview.push(item);
    else state.waitingQa.push(item);
  }
  for (const group of [...Object.values(state), rigPose]) group.sort((a, b) => b.newest - a.newest);
  const read = config.review.decisions ? readDecisionsFile(config.review.decisions) : undefined;
  return { ...state, rigPose, error: read && "error" in read ? read.error : undefined };
}

export class Refused extends Error {
  readonly status: number;
  readonly details: Record<string, unknown>;
  constructor(status: number, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const SEEN_LENGTH = 12;

export function refuseUnseen(asset: string, seen: unknown, current: string[]) {
  if (seen === undefined) return;
  if (!Array.isArray(seen) || !seen.every((sha) => typeof sha === "string"))
    throw new Refused(400, `seen must list the first ${SEEN_LENGTH} characters of the sha256 of each file on screen`);
  const now = new Set(current.map((sha) => sha.slice(0, SEEN_LENGTH)));
  const shown = new Set(seen);
  if (shown.size !== now.size || !seen.every((sha) => now.has(sha)))
    throw new Refused(409, `${asset} was drawn again since it was shown`);
}

export type DecisionRequest = {
  seen?: string[];
  asset?: string;
  round?: string;
  decision?: string;
  comment?: string;
  text?: string;
  view_comments?: Record<string, string>;
};

const VIEW_TAG = /(^|\s)@(\w+)/g;
const wordsIn = (text: string) => /[\p{L}\p{N}]/u.test(text);

export function parseTaggedComment(
  text: string,
  views: string[],
): { comment: string; view_comments: Record<string, string> } {
  const unknown: string[] = [];
  const parts: { tags: string[]; text: string }[] = [{ tags: [], text: "" }];
  let cursor = 0;
  for (const match of text.matchAll(VIEW_TAG)) {
    const start = (match.index ?? 0) + match[1].length;
    parts[parts.length - 1].text += text.slice(cursor, start);
    cursor = start + match[2].length + 1;
    const view = match[2].toLowerCase();
    if (!views.includes(view)) unknown.push(`@${match[2]}`);
    const last = parts[parts.length - 1];
    if (last.tags.length && !wordsIn(last.text)) {
      last.text = "";
      if (!last.tags.includes(view)) last.tags.push(view);
    } else parts.push({ tags: [view], text: "" });
  }
  parts[parts.length - 1].text += text.slice(cursor);
  const dangling = parts.slice(1).find((part) => !wordsIn(part.text));
  if (!unknown.length && dangling)
    throw new Refused(400, `@${dangling.tags.join(", @")} has no text: write what to change after the tag`);
  if (unknown.length)
    throw new Refused(
      400,
      `unknown view tag ${unknown.join(", ")}: this asset has ${views.map((v) => `@${v}`).join(", ")}`,
    );
  const oneLineText = (value: string) =>
    value
      .split(/\s+/)
      .filter(Boolean)
      .join(" ")
      .replace(/^[\s:;,.\-–—]+/, "");
  const viewComments: Record<string, string[]> = {};
  for (const part of parts.slice(1)) {
    const said = oneLineText(part.text);
    if (said) for (const view of part.tags) viewComments[view] = [...(viewComments[view] ?? []), said];
  }
  return {
    comment: oneLineText(parts[0].text),
    view_comments: Object.fromEntries(views.filter((v) => viewComments[v]).map((v) => [v, viewComments[v].join("; ")])),
  };
}

export function writeJsonAtomically(path: string, data: unknown): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  const fd = openSync(temporary, "w");
  try {
    writeSync(fd, `${JSON.stringify(data, null, 1)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

const oneLine = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");

const viewList = (views: string[]) => `${views.join(", ")} ${views.length === 1 ? "view" : "views"}`;

function redrawScope(entry: Decision, stillApproved: string[]): string {
  const reopened = entry.reopens ?? [];
  if (!reopened.length) return "";
  const one = stillApproved.length === 1;
  const kept = stillApproved.length
    ? ` The ${viewList(stillApproved)} ${one ? "stays" : "stay"} approved: do not redraw ${one ? "it" : "them"}.`
    : "";
  return `The approved ${viewList(reopened)} ${reopened.length === 1 ? "is" : "are"} reopened for a redraw.${kept}`;
}

export function reviewMessage(entry: Decision, decisionsFile: string, stillApproved: string[] = []): string {
  const perView = Object.entries(entry.view_comments)
    .map(([view, text]) => `${view}: ${oneLine(text)}`)
    .join("; ");
  return [
    `Review comment on asset ${entry.asset}, round ${entry.round}: not approved.`,
    entry.comment ? `Comment: ${oneLine(entry.comment)}.` : "",
    perView ? `Per view: ${perView}.` : "",
    redrawScope(entry, stillApproved),
    `Recorded in ${basename(decisionsFile)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

const writeAtomically = (path: string, entries: unknown[]) => writeJsonAtomically(path, { version: 1, entries });

export async function notifyAll(commands: Notify[], summary: string): Promise<Record<string, boolean>> {
  const results = await Promise.all(
    commands.map(async ({ name, command, intro }) => {
      try {
        await run(command[0], [...command.slice(1), `${intro} ${summary}`.trim()], { timeout: NOTIFY_TIMEOUT_MS });
        return [name, true] as const;
      } catch {
        return [name, false] as const;
      }
    }),
  );
  return Object.fromEntries(results);
}

const notify = (config: Config, entry: Decision, stillApproved: string[]) =>
  notifyAll(config.review.notify, reviewMessage(entry, config.review.decisions ?? "", stillApproved));

let queue: Promise<unknown> = Promise.resolve();

export function serialised<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work);
  queue = next.catch(() => undefined);
  return next;
}

export const recordDecision = (config: Config, body: unknown, agentTask?: string): Promise<Decision> =>
  serialised(() => {
    refuseAFleetTask(agentTask);
    return decide(config, body);
  });

function refuseAFleetTask(agentTask: string | undefined) {
  if (isAFleetTask(agentTask))
    throw new Refused(409, "only the person decides on these images, on the Review page; nothing changed");
}

function validRequest(body: unknown): DecisionRequest {
  const request = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as Record<
    string,
    unknown
  >;
  const optionalText = (value: unknown) => value === undefined || typeof value === "string";
  const viewComments = request.view_comments;
  const validViewComments =
    viewComments === undefined ||
    (typeof viewComments === "object" &&
      viewComments !== null &&
      !Array.isArray(viewComments) &&
      Object.values(viewComments).every((v) => typeof v === "string"));
  if (
    typeof request.asset !== "string" ||
    typeof request.round !== "string" ||
    !optionalText(request.comment) ||
    !optionalText(request.text) ||
    !validViewComments
  ) {
    throw new Refused(
      400,
      "send asset and round as text, an optional comment as text and optional view_comments as text by view",
    );
  }
  if (request.decision !== "approve" && request.decision !== "comment")
    throw new Refused(400, "decision must be approve or comment");
  return request as DecisionRequest;
}

async function decide(config: Config, body: unknown): Promise<Decision> {
  const file = config.review.decisions;
  if (!file) throw new Refused(404, "no decisions file configured: set review.decisions");
  const request = validRequest(body);
  const state = reviewState(config);
  const item = [state.toReview, state.approved, state.commented, state.openFindings, state.waitingQa, state.rigPose]
    .flat()
    .find((i) => i.asset === request.asset && i.round === request.round);
  if (!item)
    throw new Refused(
      409,
      `${request.round} is not the current round of ${request.asset}: it changed, or the asset has no drawn view`,
    );
  refuseUnseen(
    item.asset,
    request.seen,
    Object.values(item.views).map(({ sha }) => sha),
  );
  const approvedAlready = item.role === "rig-pose" ? item.last?.decision === "approved" : state.approved.includes(item);
  if (request.decision === "approve" && item.role === "rig-pose" && !state.approved.some((i) => i.asset === item.asset))
    throw new Refused(409, `approve the concept of ${item.asset} first: a rig-pose image is redrawn from it`);
  if (request.decision === "approve" && approvedAlready)
    throw new Refused(409, `${request.asset} round ${request.round} is already approved`);
  const views = Object.keys(item.views);
  const entry: Decision = {
    asset: item.asset,
    round: item.round,
    views,
    decision: request.decision === "approve" ? "approved" : "comment",
    comment: "",
    view_comments: {},
    at: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
  };
  if (request.decision === "comment" && request.text !== undefined) {
    Object.assign(entry, parseTaggedComment(request.text, views), { text: request.text.trim() });
  } else if (request.decision === "comment") {
    entry.comment = (request.comment ?? "").trim();
    entry.view_comments = Object.fromEntries(
      Object.entries(request.view_comments ?? {})
        .filter(([view, text]) => views.includes(view) && text.trim())
        .map(([view, text]) => [view, text.trim()]),
    );
  }
  if (request.decision === "comment") {
    if (!entry.comment && !Object.keys(entry.view_comments).length) throw new Refused(400, "a comment needs some text");
    const named = Object.keys(entry.view_comments);
    const reopened = (entry.comment || !named.length ? views : named).filter((view) => item.views[view].approved);
    if (reopened.length) entry.reopens = reopened;
  }
  const entries = [...decisionsToExtend(file), entry];
  writeAtomically(file, entries);
  if (entry.decision === "comment") {
    const stillApproved = views.filter((view) => item.views[view].approved && !entry.reopens?.includes(view));
    entry.notified = await notify(config, entry, stillApproved);
    try {
      writeAtomically(file, entries);
    } catch (error) {
      console.error(error);
    }
  }
  return entry;
}
