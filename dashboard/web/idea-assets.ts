import { type ResultType, TYPE_LABEL } from "./asset-types.ts";
import { type Idea, ideaOf, redraw } from "./idea-library.ts";
import { type ListRow, rowAnchor, waitingRows } from "./idea-list.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { type ModelPreview, modelPicture, previewSays } from "./model-preview.ts";
import { CHIP_ORDER, type ChipState, stateChip } from "./states.ts";
import { readShared } from "./requests.ts";

type BoardRow = {
  asset: string;
  state: ChipState;
  types: ResultType[];
  picture?: string;
  model?: { model: string; preview: ModelPreview };
};
export type Tile = {
  name: string;
  href: string;
  rank: number;
  picture: string;
  says: string;
  state: string;
  type: ResultType | undefined;
  by: string | undefined;
};

export const PERSON = "owner";
const TILES_SHOWN = 6;
const TILES_SHOWN_ON_A_PHONE = 3;
const NOT_ON_THE_PIPELINE = CHIP_ORDER.length;
const WANTED = NOT_ON_THE_PIPELINE + 1;
const phone = matchMedia("(max-width: 760px)");

let base = "";
let thumbnailOf: (path: string) => string = () => "";
let boardText = "";
let boardRows: Map<string, BoardRow> | undefined;
const openGroups = new Set<string>();
const openFamilies = new Set<string>();

export function initIdeaAssets(options: { base: string; thumbnailOf: (path: string) => string }) {
  ({ base, thumbnailOf } = options);
  phone.addEventListener("change", redraw);
}

export async function loadAssetStates() {
  const res = await readShared(`${base}/api/board`);
  if (!res.ok) return;
  const text = await res.text();
  if (text === boardText) return;
  boardText = text;
  const { assets } = JSON.parse(text) as { assets: BoardRow[] };
  boardRows = new Map(assets.map((row) => [row.asset, row]));
  redraw();
}

export function showStill(model: string, preview: ModelPreview) {
  const row = [...(boardRows?.values() ?? [])].find((each) => each.model?.model === model);
  if (!row?.model) return;
  row.model.preview = preview;
  boardText = "";
  redraw();
}

function existingTile(asset: string, by: string | undefined): Tile {
  const row = boardRows?.get(asset);
  const type = boardRows && (row?.types.at(-1) ?? "2d");
  const preview = type === "3d" ? row?.model?.preview : undefined;
  const path = row?.picture;
  return {
    name: asset,
    href: `${base}/assets?${new URLSearchParams({ ...(type ? { type } : {}), asset })}`,
    rank: row ? CHIP_ORDER.indexOf(row.state) : NOT_ON_THE_PIPELINE,
    picture:
      type === "3d"
        ? modelPicture(preview, `<svg class="ic" aria-hidden="true"><use href="#${ICONS.prop}"/></svg>`)
        : path
          ? `<img loading="lazy" decoding="async" width="160" height="160" src="${esc(thumbnailOf(path))}" alt="">`
          : `<span class="pic-blank" aria-hidden="true">${esc(asset.charAt(0).toUpperCase())}</span>`,
    says: previewSays(preview),
    state: row ? stateChip(row.state) : "",
    type,
    by,
  };
}

const wantedTile = ({ id, name, ends_as: type, proposed_by: by }: ListRow): Tile => ({
  name,
  href: `${base}/ideas?tab=assets#${rowAnchor(id)}`,
  rank: WANTED,
  picture: "",
  says: "",
  state: "<span>wanted</span>",
  type,
  by,
});

function tileHtml(tile: Tile): string {
  const { name, href, picture, says, state, type, by } = tile;
  const wanted = isWanted(tile);
  return `<li class="gallery-tile asset-tile${wanted ? " is-wanted" : ""}"><a class="pic" data-nav href="${esc(href)}" aria-label="Open ${esc(name)}${wanted ? " on the asset list" : ""}">${picture}${type ? `<span class="idea-type">${TYPE_LABEL[type]}</span>` : ""}</a>
    <span class="asset-name" title="${esc(name)}">${esc(name)}</span>${says}<span class="asset-chips">${state}</span>${by && by !== PERSON ? `<span class="idea-by" title="by ${esc(by)}">by ${esc(by)}</span>` : ""}</li>`;
}

const tilesHtml = (tiles: Tile[], open: boolean) =>
  `<ul class="idea-assets${open ? " is-open" : ""}">${tiles.map(tileHtml).join("")}</ul>`;
const matches = (name: string, words: string) => name.toLowerCase().includes(words);
const wantedFrom = (ids: Set<string>) => waitingRows().filter(({ entries }) => entries.some((id) => ids.has(id)));

export const isFoundByAsset = ({ id, used_by: used }: Idea, words: string): boolean =>
  (used?.assets.some((asset) => matches(asset, words)) ?? false) ||
  wantedFrom(new Set([id])).some(({ name }) => matches(name, words));

function tilesOf(members: Idea[], words: string): Tile[] {
  const linkedByAnAgent = new Map(
    members
      .flatMap(({ used_by: used }) => used?.links ?? [])
      .filter(({ by }) => by !== PERSON)
      .map(({ asset, by }) => [asset, by]),
  );
  const existing = new Set(members.flatMap(({ used_by: used }) => used?.assets ?? []));
  const isFound = ({ name }: Tile) => words !== "" && matches(name, words);
  return [
    ...[...existing].map((asset) => existingTile(asset, linkedByAnAgent.get(asset))),
    ...wantedFrom(new Set(members.map(({ id }) => id))).map(wantedTile),
  ].sort(
    (a, b) =>
      Number(isFound(b)) - Number(isFound(a)) ||
      a.rank - b.rank ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
}

export const isWanted = ({ rank }: Tile) => rank === WANTED;
export const assetsOf = (idea: Idea) => tilesOf([idea], "");

export function assetsBeside(group: string, members: Idea[], words: string): string {
  const tiles = tilesOf(members, words);
  if (!tiles.length) return `<p class="idea-no-asset muted">no asset yet</p>`;
  const few = phone.matches ? TILES_SHOWN_ON_A_PHONE : TILES_SHOWN;
  const open = openGroups.has(group);
  const more =
    tiles.length > few
      ? `<button type="button" class="btn ghost" data-action="ideas-assets" data-value="${esc(group)}" aria-expanded="${open}" aria-label="${open ? "Show fewer" : `+${tiles.length - few} more`} assets of ${esc(group || "Not grouped")}">${open ? "Show fewer" : `+${tiles.length - few} more`}</button>`
      : "";
  return `<div class="idea-from">${tilesHtml(open ? tiles : tiles.slice(0, few), open)}${more}</div>`;
}

function familyHtml(family: string, rows: ListRow[]): string {
  const open = openFamilies.has(family);
  return `<div class="idea-family" data-family="${esc(family)}"><button type="button" class="idea-family-head" data-action="ideas-family" data-value="${esc(family)}" aria-expanded="${open}"><svg class="ic sm" aria-hidden="true"><use href="#${ICONS.next}"/></svg><span>${esc(family || "no family")}</span><span class="idea-count mono">${rows.length}</span></button>${open ? tilesHtml(rows.map(wantedTile), true) : ""}</div>`;
}

export function wantedWithNoIdea(words: string): string {
  const rows = waitingRows().filter(({ entries, name }) => !entries.some(ideaOf) && matches(name, words));
  if (!rows.length) return "";
  const familyOf = ({ family = "" }: ListRow) => family;
  const families = [...new Set(rows.map(familyOf))].sort(
    (a, b) => Number(a === "") - Number(b === "") || a.localeCompare(b, undefined, { numeric: true }),
  );
  return `<section class="idea-unlinked" aria-labelledby="ideas-unlinked"><h2 id="ideas-unlinked">Wanted, no idea <span class="idea-count mono">${rows.length}</span></h2>${families
    .map((family) =>
      familyHtml(
        family,
        rows.filter((row) => familyOf(row) === family),
      ),
    )
    .join("")}</section>`;
}

export function handleIdeaAssetsAction(action: string | undefined, target: HTMLElement): boolean {
  const opened = action === "ideas-assets" ? openGroups : action === "ideas-family" ? openFamilies : undefined;
  const name = target.closest<HTMLElement>("[data-value]")?.dataset.value;
  if (!opened || name === undefined) return false;
  if (!opened.delete(name)) opened.add(name);
  redraw();
  return true;
}
