import sharp from "sharp";
import { MAX_PIXELS } from "../references/images.ts";
import { GLYPH_HEIGHT, inkOf, textWidth } from "./font.ts";
import { type Colour, filled, type Pixels, RGB } from "./pixels.ts";

export type SheetCell = { label: string; file?: string; instead?: string };
export type SheetGroup<Cell extends SheetCell> = { title: string; cells: (Cell | undefined)[] };
export type SheetLayout<Cell extends SheetCell> = { columns: number; groups: SheetGroup<Cell>[] };
export type Drawn<Cell> = { png: Uint8Array; width: number; height: number; unreadable: Set<Cell> };

export const MOST_COLUMNS = 4;

const CELL = 496;
const GAP = 12;
const LABEL_SCALE = 4;
const TITLE_SCALE = 5;
const LEAST_SCALE = 2;
const LABEL_HEIGHT = GLYPH_HEIGHT * LABEL_SCALE + GAP;
const TITLE_HEIGHT = GLYPH_HEIGHT * TITLE_SCALE + GAP;
const ROW_HEIGHT = LABEL_HEIGHT + CELL + GAP;

const BACKGROUND: Colour = [32, 32, 36];
const BEHIND_PICTURES: Colour = [232, 232, 232];
const INK: Colour = [255, 255, 255];

const rowsOf = (cells: number, columns: number) => Math.ceil(cells / columns);

export function sheetSize<Cell extends SheetCell>({ columns, groups }: SheetLayout<Cell>) {
  const height = groups.reduce(
    (sum, { cells }) => sum + TITLE_HEIGHT + rowsOf(cells.length, columns) * ROW_HEIGHT + GAP,
    GAP,
  );
  return { width: GAP + columns * (CELL + GAP), height };
}

function write(canvas: Pixels, text: string, left: number, top: number, room: number, wanted: number) {
  let scale = wanted;
  while (scale > LEAST_SCALE && textWidth(text, scale) > room) scale--;
  const fits = Math.floor(room / textWidth(" ", scale));
  const shown = text.length > fits ? `${text.slice(0, fits - 3)}...` : text;
  inkOf(shown, scale, (x, y) => canvas.data.set(INK, ((top + y) * canvas.width + left + x) * RGB));
}

function paste(canvas: Pixels, picture: Uint8Array, left: number, top: number) {
  for (let y = 0; y < CELL; y++)
    canvas.data.set(picture.subarray(y * CELL * RGB, (y + 1) * CELL * RGB), ((top + y) * canvas.width + left) * RGB);
}

const [r, g, b] = BEHIND_PICTURES;

async function scaled(file: string): Promise<Uint8Array | undefined> {
  try {
    return await sharp(file, { limitInputPixels: MAX_PIXELS })
      .autoOrient()
      .resize(CELL, CELL, { fit: "contain", background: { r, g, b } })
      .flatten({ background: { r, g, b } })
      .toColourspace("srgb")
      .removeAlpha()
      .raw()
      .toBuffer();
  } catch {
    return undefined;
  }
}

export async function drawSheet<Cell extends SheetCell>(layout: SheetLayout<Cell>): Promise<Drawn<Cell>> {
  const { width, height } = sheetSize(layout);
  const canvas = filled(width, height, BACKGROUND);
  const unreadable = new Set<Cell>();
  let top = GAP;
  for (const { title, cells } of layout.groups) {
    write(canvas, title, GAP, top, width - 2 * GAP, TITLE_SCALE);
    top += TITLE_HEIGHT;
    await Promise.all(
      cells.map(async (cell, index) => {
        if (!cell) return;
        const left = GAP + (index % layout.columns) * (CELL + GAP);
        const cellTop = top + Math.floor(index / layout.columns) * ROW_HEIGHT;
        write(canvas, cell.label, left, cellTop, CELL, LABEL_SCALE);
        const say = (words: string) =>
          write(canvas, words, left + GAP, cellTop + LABEL_HEIGHT + CELL / 2, CELL - 2 * GAP, LABEL_SCALE);
        if (cell.file === undefined) return say(cell.instead ?? "no picture");
        const picture = await scaled(cell.file);
        if (picture) return paste(canvas, picture, left, cellTop + LABEL_HEIGHT);
        unreadable.add(cell);
        say("cannot be read");
      }),
    );
    top += rowsOf(cells.length, layout.columns) * ROW_HEIGHT + GAP;
  }
  const png = await sharp(canvas.data, { raw: { width, height, channels: RGB } })
    .png()
    .toBuffer();
  return { png, width, height, unreadable };
}
