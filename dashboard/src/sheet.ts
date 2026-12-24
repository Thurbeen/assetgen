import { createHash } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { cacheRoot, NAME } from "../../core/src/compat.ts";
import { DESIGN_OUTPUT, PREVIEW_STAGE } from "../../core/src/designs.ts";
import { drawSheet, MOST_COLUMNS, type SheetGroup, sheetSize } from "../../core/src/image/sheet.ts";
import { writeFileAtomic } from "../../core/src/runner/files.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import type { AssetSteps, PreviewRound, StepFile } from "../../core/src/steps.ts";
import type { Config } from "./config.ts";
import { viewOfFile } from "./monitor.ts";
import { absolute } from "./pictures.ts";
import { reportOf } from "./steps.ts";

const TALLEST = 8000;
const SHEETS_KEPT = 50;
const NOT_A_VIEW = /^turntable_\d+\.|\.matte\.png$/;

type Source = { asset: string; round: string; file: string };
type DesignCell = Source & { design: number };
type ViewCell = Source & { stage: string; view: string };
type Cell = (DesignCell | ViewCell) & { label: string };
type LegendCell = (DesignCell | ViewCell) & { unreadable?: true };

export type Sheet = { sheet: string; width: number; height: number; cells: LegendCell[]; left_out: string[] };

const command = (...words: string[]) => `${NAME} ${words.join(" ")}`;

function assetNamed(assets: AssetSteps[], id: string): AssetSteps {
  const found = assets.find((asset) => asset.id === id);
  if (!found) throw new Refusal(`no asset ${id} in this project: list them with ${command("run list")}`);
  return found;
}

function withoutPreviews(asset: AssetSteps): Refusal {
  const queued = asset.runs.find((run) =>
    run.steps.some((step) => step.kind === "stage" && step.stage === PREVIEW_STAGE && step.state !== "done"),
  );
  const next = queued
    ? `draw it with ${command("batch run", queued.batch)}`
    : `see ${command("sheet asset", asset.id)}`;
  return new Refusal(`${asset.id} has no preview picture yet: ${next}`);
}

function previewRound(asset: AssetSteps, round: string | undefined, fix: (known: string) => string): PreviewRound {
  const rounds = asset.previews ?? [];
  const newest = rounds[0];
  if (!newest) throw withoutPreviews(asset);
  const found = round === undefined ? newest : rounds.find((each) => each.round === round);
  if (found) return found;
  const known = rounds.map((each) => each.round).join(", ");
  throw new Refusal(`${asset.id} has no preview round ${round}, only ${known}: try ${fix(newest.round)}`);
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

async function made(
  form: string,
  columns: number,
  groups: SheetGroup<Cell>[],
  tooTall: string,
  leftOut: string[] = [],
): Promise<Sheet> {
  if (sheetSize({ columns, groups }).height > TALLEST)
    throw new Refusal(`these pictures do not fit one sheet: ${tooTall}`);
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
    const preview = previewRound(asset, round, (known) => command("sheet previews", asset.id, "--round", known));
    return { title: `${asset.id}  ${preview.round}`, cells: designCells(config, asset.id, preview) };
  });
  const columns = Math.min(MOST_COLUMNS, Math.max(...groups.map(({ cells }) => cells.length)));
  const first = chosen.slice(0, Math.ceil(chosen.length / 2)).map(({ id }) => id);
  return made(
    "previews",
    columns,
    groups,
    `name fewer assets, as in ${command("sheet previews", ...first)}`,
    named.length ? [] : assets.filter((asset) => !has(asset)).map(({ id }) => id),
  );
}

export function compareSheet(config: Config, id: string, rounds: [string, string]): Promise<Sheet> {
  const asset = assetNamed(reportOf(config).assets, id);
  const [left, right] = rounds.map((round, at) => {
    const fix = (known: string) => command("sheet compare", id, ...rounds.with(at, known));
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

const viewLabel = (file: StepFile) => viewOfFile(basename(file.path)) ?? basename(file.path).replace(/\.\w+$/, "");

export function assetSheet(config: Config, id: string): Promise<Sheet> {
  const asset = assetNamed(reportOf(config).assets, id);
  const newest = new Map<string, (Cell & ViewCell)[]>();
  for (const step of asset.runs.flatMap((run) => run.steps)) {
    if (step.kind !== "stage" || step.stage === PREVIEW_STAGE) continue;
    const pictures = step.outputs.filter(({ media, path }) => media === "image" && !NOT_A_VIEW.test(basename(path)));
    if (!pictures.length) continue;
    newest.set(
      step.stage,
      pictures.map((file) => {
        const view = viewLabel(file);
        const label = `${step.stage}  ${view}`;
        return {
          asset: id,
          round: step.round ?? "",
          stage: step.stage,
          view,
          file: absolute(config, file.path),
          label,
        };
      }),
    );
  }
  const cells = [...newest.values()].flat();
  if (!cells.length) {
    if (!asset.previews) throw withoutPreviews(asset);
    throw new Refusal(`${id} has no picture past its previews yet: see ${command("sheet previews", id)}`);
  }
  return made(
    "asset",
    Math.min(MOST_COLUMNS, cells.length),
    [{ title: id, cells }],
    `read their paths with ${command("run list --json")}`,
  );
}

const cellLine = (cell: LegendCell) => {
  const what = "design" in cell ? `design ${cell.design}` : `${cell.stage} ${cell.view}`;
  return [cell.asset, cell.round, what, ...(cell.unreadable ? ["cannot be read"] : []), cell.file].join("  ");
};

export const sheetLines = ({ sheet, width, height, cells, left_out }: Sheet): string =>
  [
    `${sheet}  ${width}x${height}`,
    ...cells.map((cell) => `  ${cellLine(cell)}`),
    ...(left_out.length ? [`left out, no preview to show: ${left_out.join(", ")}`] : []),
  ].join("\n");
