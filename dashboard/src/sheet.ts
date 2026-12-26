import { createHash } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cacheRoot, NAME } from "../../core/src/compat.ts";
import { keptSteps } from "../../core/src/current-version.ts";
import { DESIGN_OUTPUT, PREVIEW_STAGE } from "../../core/src/designs.ts";
import { drawSheet, MOST_COLUMNS, type SheetGroup, sheetSize } from "../../core/src/image/sheet.ts";
import { writeFileAtomic } from "../../core/src/runner/files.ts";
import { loadManifest } from "../../core/src/runner/plan.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import { type AssetSteps, mediaOf, type PreviewRound, type StepFile } from "../../core/src/steps.ts";
import { type LineEntry, NOT_A_VIEW, type VersionState } from "../../core/src/version-line.ts";
import type { Config } from "./config.ts";
import { viewOfFile } from "./monitor.ts";
import { absolute } from "./pictures.ts";
import { reportOf } from "./steps.ts";

const TALLEST = 8000;
const SHEETS_KEPT = 50;

type Source = { asset: string; round: string; file: string };
type DesignCell = Source & { design: number };
type ViewCell = Source & { stage: string; view: string };
type VersionCell = { asset: string; version: number; state: VersionState; file?: string; instead?: string };
type AnyCell = DesignCell | ViewCell | VersionCell;
type Cell = AnyCell & { label: string };
type LegendCell = AnyCell & { unreadable?: true };

export type Sheet = { sheet: string; width: number; height: number; cells: LegendCell[]; left_out: string[] };

const command = (...words: string[]) => `${NAME} ${words.join(" ")}`;
const READ_PATHS = `read their paths with ${command("run list --json")}`;

function assetNamed(assets: AssetSteps[], id: string): AssetSteps {
  const found = assets.find((asset) => asset.id === id);
  if (!found) throw new Refusal(`no asset ${id} in this project: list them with ${command("run list")}`);
  return found;
}

function nextCommand(asset: AssetSteps, isWanted: (stage: string) => boolean): string {
  for (const { batch, state, steps } of asset.runs) {
    const open = steps.find((step) => step.kind === "stage" && isWanted(step.stage) && step.state !== "done");
    if (!open) continue;
    if (state === "stopped") return `its batch is stopped, release it with ${command("batch resume", batch)}`;
    if (open.state === "failed") return `${open.stage} failed, read why with ${command("run list --json")}`;
    if (open.state === "running") return `${open.stage} is running, follow it with ${command("batch list")}`;
    return `draw it with ${command("batch run", batch)}`;
  }
  return `see its stages with ${command("run list --json")}`;
}

const isPreview = (stage: string) => stage === PREVIEW_STAGE;

function previewRound(asset: AssetSteps, round: string | undefined, fix: (known: string[]) => string): PreviewRound {
  const rounds = asset.previews ?? [];
  const newest = rounds[0];
  if (!newest) throw new Refusal(`${asset.id} has no preview picture yet: ${nextCommand(asset, isPreview)}`);
  const found = round === undefined ? newest : rounds.find((each) => each.round === round);
  if (found) return found;
  const known = rounds.map((each) => each.round);
  throw new Refusal(`${asset.id} has no preview round ${round}, only ${known.join(", ")}: try ${fix(known)}`);
}

const designOf = (file: StepFile) => Number(DESIGN_OUTPUT.exec(file.path)?.[1]);

const designCells = (config: Config, asset: string, { round, designs }: PreviewRound): (Cell & DesignCell)[] =>
  designs
    .map((file) => ({ asset, round, design: designOf(file), file: absolute(config, file.path) }))
    .sort((a, b) => a.design - b.design)
    .map((cell) => ({ ...cell, label: `${cell.design}` }));

function keepNewest(folder: string) {
  const byAge = readdirSync(folder)
    .filter((name) => name.endsWith(".png"))
    .map((name) => ({ path: join(folder, name), at: statSync(join(folder, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  for (const { path } of byAge.slice(SHEETS_KEPT)) rmSync(path, { force: true });
}

const fits = (columns: number, groups: SheetGroup<Cell>[]) => sheetSize({ columns, groups }).height <= TALLEST;

async function made(
  form: string,
  columns: number,
  groups: SheetGroup<Cell>[],
  tooTall: string,
  leftOut: string[] = [],
): Promise<Sheet> {
  if (!fits(columns, groups)) throw new Refusal(`these pictures do not fit one sheet: ${tooTall}`);
  const { png, width, height, unreadable } = await drawSheet({ columns, groups });
  const folder = join(cacheRoot(), "sheets");
  const sheet = join(folder, `${form}-${createHash("sha256").update(png).digest("hex").slice(0, 12)}.png`);
  writeFileAtomic(sheet, png);
  keepNewest(folder);
  const cells = groups.flatMap((group) =>
    group.cells.flatMap((cell) => {
      if (!cell) return [];
      const { label: _, ...source } = cell;
      return [{ ...source, ...(unreadable.has(cell) ? { unreadable: true as const } : {}) }];
    }),
  );
  return { sheet, width, height, cells, left_out: leftOut };
}

export function previewSheet(config: Config, named: string[], round: string | undefined): Promise<Sheet> {
  const { assets } = reportOf(config);
  const has = (asset: AssetSteps) => (asset.previews ?? []).some((each) => round === undefined || each.round === round);
  const chosen = named.length ? [...new Set(named)].map((id) => assetNamed(assets, id)) : assets.filter(has);
  if (!chosen.length) {
    const next = round === undefined ? command("batch list") : command("sheet previews");
    throw new Refusal(
      `no asset has a preview picture${round === undefined ? " yet" : ` in round ${round}`}: see ${next}`,
    );
  }
  const groups = chosen.map((asset) => {
    const preview = previewRound(asset, round, ([newest = ""]) =>
      command("sheet previews", asset.id, "--round", newest),
    );
    return { title: `${asset.id}  ${preview.round}`, cells: designCells(config, asset.id, preview) };
  });
  const columns = Math.min(MOST_COLUMNS, Math.max(...groups.map(({ cells }) => cells.length)));
  const fitting = chosen.filter((_, at) => fits(columns, groups.slice(0, at + 1))).map(({ id }) => id);
  const fewer = command("sheet previews", ...fitting, ...(round === undefined ? [] : ["--round", round]));
  return made(
    "previews",
    columns,
    groups,
    fitting.length ? `name fewer assets, as in ${fewer}` : READ_PATHS,
    named.length ? [] : assets.filter((asset) => !has(asset)).map(({ id }) => id),
  );
}

export function compareSheet(config: Config, id: string, rounds: [string, string]): Promise<Sheet> {
  const asset = assetNamed(reportOf(config).assets, id);
  const [left, right] = rounds.map((round, at) => {
    const fix = (known: string[]) => {
      const other = known.find((each) => each !== rounds[1 - at]);
      return other ? command("sheet compare", id, ...rounds.with(at, other)) : command("sheet previews", id);
    };
    return designCells(config, id, previewRound(asset, round, fix)).map((cell) => ({
      ...cell,
      label: `${cell.round}  ${cell.design}`,
    }));
  }) as [(Cell & DesignCell)[], (Cell & DesignCell)[]];
  const designs = [...new Set([...left, ...right].map(({ design }) => design))].sort((a, b) => a - b);
  const cells = designs.flatMap((design) => [left, right].map((side) => side.find((cell) => cell.design === design)));
  return made(
    "compare",
    2,
    [{ title: id, cells }],
    `show one round with ${command("sheet previews", id, "--round", rounds[1])}`,
  );
}

type Recorded = { stage: string; round: string; path: string };

function recordedPictures(config: Config, runner: boolean, asset: AssetSteps): Recorded[] {
  const recorded = runner
    ? Object.entries(loadManifest(config.store, asset.id)?.rounds ?? {}).flatMap(([round, { stages }]) =>
        Object.entries(stages).flatMap(([stage, { outputs }]) =>
          Object.keys(outputs).map((path) => ({ stage, round, path: `${asset.id}/${path}` })),
        ),
      )
    : asset.runs.flatMap((run) =>
        run.steps.flatMap(({ stage, round = run.round, outputs }) =>
          outputs.map(({ path }) => ({ stage, round, path })),
        ),
      );
  const kept = keptSteps(config.store, asset.id);
  const isCurrent = ({ stage, round }: Recorded) =>
    !kept || kept.some((step) => step.stage === stage && step.round === round);
  return recorded
    .filter(isCurrent)
    .filter(({ stage, path }) => !isPreview(stage) && mediaOf(path) === "image" && !NOT_A_VIEW.test(basename(path)));
}

const viewIn = (path: string) => viewOfFile(basename(path)) ?? basename(path).replace(/\.\w+$/, "");

export type VersionPictures = { label: string; stage: string; round: string; files: string[] };
export type PicturePair = [VersionPictures, VersionPictures];

export function versionSheet(config: Config, id: string, pairs: PicturePair[]): Promise<Sheet> {
  const cells = pairs.flatMap((pair) => {
    const [left, right] = pair.map(({ label, stage, round, files }) =>
      files
        .filter((path) => mediaOf(path) === "image" && !NOT_A_VIEW.test(basename(path)))
        .map((path) => {
          const view = viewIn(path);
          return { asset: id, round, stage, view, file: absolute(config, path), label: `${label}  ${view}` };
        }),
    ) as [(Cell & ViewCell)[], (Cell & ViewCell)[]];
    if (!left.length || !right.length) return [];
    const views = [...new Set([...left, ...right].map(({ view }) => view))];
    return views.flatMap((view) => [left, right].map((side) => side.find((cell) => cell.view === view)));
  });
  if (!cells.length) throw new Refusal("no step that ran again has a picture in both versions");
  return made("versions", 2, [{ title: id, cells }], READ_PATHS);
}

export function lineSheet(
  config: Config,
  asset: string,
  versions: Pick<LineEntry, "version" | "state" | "preview" | "results">[],
): Promise<Sheet> {
  if (!versions.some(({ preview }) => preview !== null)) throw new Refusal(`no version of ${asset} has a preview yet`);
  const cells = versions.map(({ version, state, preview, results }) => ({
    asset,
    version,
    state,
    ...(preview === null
      ? { instead: results.length ? "no preview" : "no result" }
      : { file: absolute(config, preview) }),
    label: `Version ${version}  ${state}`,
  }));
  return made(
    "line",
    Math.min(MOST_COLUMNS, cells.length),
    [{ title: asset, cells }],
    `read their paths with ${command("asset versions", asset)}`,
  );
}

export function assetSheet(config: Config, id: string): Promise<Sheet> {
  const report = reportOf(config);
  const asset = assetNamed(report.assets, id);
  const newest = new Map<string, Cell & ViewCell>();
  for (const { stage, round, path } of recordedPictures(config, report.runner, asset)) {
    const view = viewIn(path);
    const label = `${stage}  ${view}  ${round}`;
    newest.set(`${stage}/${view}`, { asset: id, round, stage, view, file: absolute(config, path), label });
  }
  const cells = [...newest.values()];
  if (!cells.length) {
    if (asset.previews)
      throw new Refusal(`${id} has no picture past its previews yet: see ${command("sheet previews", id)}`);
    throw new Refusal(`${id} has no picture yet: ${nextCommand(asset, () => true)}`);
  }
  return made("asset", Math.min(MOST_COLUMNS, cells.length), [{ title: id, cells }], READ_PATHS);
}

function wordsOf(cell: AnyCell): string[] {
  if ("version" in cell) return [`Version ${cell.version}`, cell.state];
  return [cell.round, "design" in cell ? `design ${cell.design}` : `${cell.stage} ${cell.view}`];
}

const cellLine = (cell: LegendCell) =>
  [
    cell.asset,
    ...wordsOf(cell),
    ...(cell.unreadable ? ["cannot be read"] : []),
    cell.file ?? ("instead" in cell ? cell.instead : undefined) ?? "no picture",
  ].join("  ");

export const sheetLines = ({ sheet, width, height, cells, left_out }: Sheet): string =>
  [
    `${sheet}  ${width}x${height}`,
    ...cells.map((cell) => `  ${cellLine(cell)}`),
    ...(left_out.length ? [`left out, no preview to show: ${left_out.join(", ")}`] : []),
  ].join("\n");
