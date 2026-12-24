import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import Type, { type Static } from "typebox";
import { parse } from "./contract.ts";
import { readLibrary, referencePath, sha256Of } from "./references/library.ts";
import { writeFileAtomic } from "./runner/files.ts";
import { Refusal } from "./runner/queue.ts";
import { Name } from "./schema/common.ts";
import type { PinnedFile } from "./workers/klein/style.ts";

const closed = { additionalProperties: false } as const;
const Side = Type.Integer({ minimum: 256, maximum: 2048, multipleOf: 16 });
const Picture = Type.String({ minLength: 1, description: "the id of a ready idea, or a picture file" });

const FinalRow = Type.Object(
  {
    id: Name,
    kind: Type.String({ minLength: 1, description: "a kind of the project config: it decides the rest pose" }),
    prompt: Type.String({ minLength: 1, maxLength: 4000 }),
    subject: Type.Optional(Picture),
    styles: Type.Optional(Type.Array(Picture, { maxItems: 3 })),
    width: Type.Optional(Side),
    height: Type.Optional(Side),
    seed: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  closed,
);

const FinalList = Type.Object({ images: Type.Array(FinalRow, { minItems: 1 }) }, closed);

export type FinalRow = Static<typeof FinalRow>;
export type PinnedPictures = Record<string, PinnedFile>;
export type ListedImage = { row: FinalRow; subject: PinnedPictures; styles: PinnedPictures };

const PICTURES = new Set([".png", ".jpg", ".jpeg", ".webp"]);

type Copy = { to: string; bytes: Uint8Array };

function sourceOf(store: string, listFile: string, picture: string): string {
  const idea = readLibrary(store).find(({ id }) => id === picture);
  if (idea) {
    const still = idea.picture?.stills[0];
    if (idea.state !== "ready" || !still) throw new Refusal(`the idea ${picture} is not ready or has no picture`);
    return referencePath(store, still.file);
  }
  return isAbsolute(picture) ? picture : resolve(dirname(listFile), picture);
}

export function readFinalList(store: string, listFile: string): { images: ListedImage[]; keepPictures: () => void } {
  let listed: unknown;
  try {
    listed = JSON.parse(readFileSync(listFile, "utf8"));
  } catch (error) {
    throw new Refusal(`cannot read the list ${listFile}: ${(error as Error).message}`);
  }
  const copies: Copy[] = [];
  const pinned = (id: string, picture: string): PinnedPictures => {
    const from = sourceOf(store, listFile, picture);
    const type = extname(from).toLowerCase();
    if (!PICTURES.has(type) || !existsSync(from))
      throw new Refusal(`${id}: ${picture} is neither a ready idea nor a PNG, JPEG or WebP file`);
    const bytes = readFileSync(from);
    const sha256 = sha256Of(bytes);
    const file = `references/${sha256.slice(0, 16)}${type}`;
    copies.push({ to: join(store, id, file), bytes });
    return { [file]: { file, sha256 } };
  };
  const images = parse(FinalList, listed, listFile).images.map((row) => ({
    row,
    subject: row.subject === undefined ? {} : pinned(row.id, row.subject),
    styles: Object.assign({}, ...(row.styles ?? []).map((style) => pinned(row.id, style))) as PinnedPictures,
  }));
  return {
    images,
    keepPictures: () => {
      for (const { to, bytes } of copies) writeFileAtomic(to, bytes);
    },
  };
}
