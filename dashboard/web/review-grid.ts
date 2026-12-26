import { MODEL_STILL } from "./model-preview.ts";

export type Tile = { key: string; asset: string; when: string };
export type TilePicture = { large: string; inGame: string; isModelStill?: boolean };

export const IN_GAME_SIZES = [48, 64, 96] as const;

const root = document.createElement("div");
const grid = document.createElement("div");
export const gridBar = document.createElement("div");
grid.className = "rv-grid";
grid.setAttribute("role", "group");
grid.setAttribute("aria-label", "Waiting images");
gridBar.className = "rv-bar";
gridBar.setAttribute("role", "group");
gridBar.setAttribute("aria-label", "Decide the selected images");
root.append(grid, gridBar);

const tiles = new Map<string, HTMLElement>();

function lazyImage(src: string, { isModelStill }: TilePicture): HTMLImageElement {
  const image = document.createElement("img");
  if (isModelStill) image.className = MODEL_STILL;
  image.loading = "lazy";
  image.decoding = "async";
  image.alt = "";
  image.draggable = false;
  image.src = src;
  return image;
}

function makeTile({ key, asset, when }: Tile, picture: TilePicture | undefined): HTMLElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "rv-tile";
  el.title = asset;
  Object.assign(el.dataset, { action: "grid-tile", asset, key });
  el.setAttribute("aria-pressed", "false");
  const pictures = document.createElement("span");
  pictures.className = "rv-tile-picture";
  if (picture) {
    const inGame = document.createElement("span");
    inGame.className = "rv-in-game";
    inGame.append(lazyImage(picture.inGame, picture));
    pictures.append(lazyImage(picture.large, picture), inGame);
  }
  const name = document.createElement("span");
  name.className = "rv-tile-name";
  name.textContent = asset;
  const date = document.createElement("span");
  date.className = "rv-tile-date note";
  date.textContent = when;
  el.append(pictures, name, date);
  return el;
}

function hasAnotherPicture(el: HTMLElement, picture: TilePicture | undefined): boolean {
  return picture !== undefined && el.querySelector("img")?.getAttribute("src") !== picture.large;
}

function syncTiles(
  wanted: Tile[],
  selected: ReadonlyMap<string, unknown>,
  pictureOf: (key: string) => TilePicture | undefined,
) {
  const keys = new Set(wanted.map(({ key }) => key));
  for (const [key, el] of tiles) {
    if (keys.has(key)) continue;
    el.remove();
    tiles.delete(key);
  }
  let at = grid.firstElementChild;
  for (const tile of wanted) {
    let el = tiles.get(tile.key);
    if (!el || hasAnotherPicture(el, pictureOf(tile.key))) {
      const made = makeTile(tile, pictureOf(tile.key));
      if (el === at) at = at?.nextElementSibling ?? null;
      el?.remove();
      tiles.set(tile.key, made);
      el = made;
    }
    if (el === at) at = at.nextElementSibling;
    else grid.insertBefore(el, at);
    const pressed = String(selected.has(tile.key));
    if (el.getAttribute("aria-pressed") !== pressed) el.setAttribute("aria-pressed", pressed);
  }
}

export const focusedInGrid = () =>
  root.contains(document.activeElement) ? (document.activeElement as HTMLElement) : undefined;

export function dockGrid(
  slot: HTMLElement,
  wanted: Tile[],
  selected: ReadonlyMap<string, unknown>,
  pictureOf: (key: string) => TilePicture | undefined,
  kept: { focus: HTMLElement | undefined; scroll: number },
) {
  syncTiles(wanted, selected, pictureOf);
  if (root.parentElement !== slot) {
    slot.replaceChildren(root);
    scrollTo(scrollX, kept.scroll);
  } else if (kept.focus?.isConnected) return;
  const remade = tiles.get(kept.focus?.dataset.key ?? "");
  (remade ?? kept.focus)?.focus({ preventScroll: true });
}
