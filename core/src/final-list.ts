import { readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import Type, { type Static } from "typebox";
import { parse } from "./contract.ts";
import { fullIdeaId } from "./references/idea-ids.ts";
import { inspectImage } from "./references/images.ts";
import { readLibrary, referencePath, sha256Of } from "./references/library.ts";
import { writeFileAtomic } from "./runner/files.ts";
import { Refusal } from "./runner/queue.ts";
import { Name } from "./schema/common.ts";
import { type Reference, SubjectPose } from "./schema/references.ts";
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
    pose: Type.Optional(SubjectPose),
    styles: Type.Optional(Type.Array(Picture, { maxItems: 3 })),
    width: Type.Optional(Side),
    height: Type.Optional(Side),
    seed: Type.Optional(Type.Integer({ minimum: 0 })),
    entries: Type.Optional(
      Type.Array(Name, {
        description: "ids of the ideas the image comes from, drafts too; nothing is drawn from them",
      }),
    ),
  },
  closed,
);

const FinalList = Type.Object({ images: Type.Array(FinalRow, { minItems: 1 }) }, closed);

export type FinalRow = Static<typeof FinalRow>;
export type PinnedPictures = Record<string, PinnedFile>;
export type ListedImage = { row: FinalRow; subject: PinnedPictures; styles: PinnedPictures; ideas: string[] };

const PICTURES = new Set([".png", ".jpg", ".jpeg", ".webp"]);

type Copy = { to: string; bytes: Uint8Array };

function sourceOf(store: string, listFile: string, picture: string): string {
  const library = readLibrary(store);
  const named = fullIdeaId(library, picture);
  const idea = library.find(({ id }) => id === named);
  if (idea) {
    const still = idea.picture?.stills[0];
    if (idea.state !== "ready" || !still) throw new Refusal(`the idea ${picture} is not ready or has no picture`);
    return referencePath(store, still.file);
  }
  return isAbsolute(picture) ? picture : resolve(dirname(listFile), picture);
}

async function pictureAt(path: string): Promise<Uint8Array> {
  if (!PICTURES.has(extname(path).toLowerCase())) throw new Error("the name does not end like a picture's");
  const bytes = readFileSync(path);
  await inspectImage(bytes);
  return bytes;
}

export function readListFile(listFile: string): unknown {
  try {
    return JSON.parse(readFileSync(listFile, "utf8"));
  } catch (error) {
    throw new Refusal(`cannot read the list ${listFile}: ${(error as Error).message}`);
  }
}

export function picturePinner(store: string, listFile: string) {
  const copies: Copy[] = [];
  const pinned = async (id: string, picture: string): Promise<PinnedFile> => {
    const from = sourceOf(store, listFile, picture);
    const bytes = await pictureAt(from).catch((error: Error) => {
      throw new Refusal(`${id}: ${picture} is neither a ready idea nor a usable PNG, JPEG or WebP: ${error.message}`);
    });
    const sha256 = sha256Of(bytes);
    const file = `references/${sha256.slice(0, 16)}${extname(from).toLowerCase()}`;
    copies.push({ to: join(store, id, file), bytes });
    return { file, sha256 };
  };
  const keepPictures = () => {
    for (const { to, bytes } of copies) writeFileAtomic(to, bytes);
  };
  return { pinned, keepPictures };
}

function ideasNamedIn(library: Reference[], { id, subject, styles = [], entries = [] }: FinalRow): string[] {
  const isKnown = (idea: string) => library.some((known) => known.id === idea);
  const listed = entries.map((given) => fullIdeaId(library, given));
  const unknown = listed.filter((idea) => !isKnown(idea));
  if (unknown.length) throw new Refusal(`${id}: no idea ${unknown.join(", ")} in the library: nothing was queued`);
  const drawnFrom = [...(subject === undefined ? [] : [subject]), ...styles].map((given) => fullIdeaId(library, given));
  return [...drawnFrom.filter(isKnown), ...listed];
}

const ideasPictured = (library: Reference[], pins: PinnedPictures): string[] =>
  library
    .filter(({ picture }) => Object.values(pins).some(({ sha256 }) => sha256 === picture?.sha256))
    .map(({ id }) => id);

export async function readFinalList(
  store: string,
  listFile: string,
): Promise<{ images: ListedImage[]; keepPictures: () => void }> {
  const listed = readListFile(listFile);
  const { pinned, keepPictures } = picturePinner(store, listFile);
  const images: ListedImage[] = [];
  const library = readLibrary(store);
  for (const row of parse(FinalList, listed, listFile).images) {
    const asked = [...(row.subject === undefined ? [] : [row.subject]), ...(row.styles ?? [])];
    const pins: PinnedPictures = {};
    for (const picture of asked) {
      const pin = await pinned(row.id, picture);
      if (Object.hasOwn(pins, pin.file)) throw new Refusal(`${row.id}: ${picture} is given twice`);
      pins[pin.file] = pin;
    }
    const subjects = row.subject === undefined ? 0 : 1;
    images.push({
      row,
      subject: Object.fromEntries(Object.entries(pins).slice(0, subjects)),
      styles: Object.fromEntries(Object.entries(pins).slice(subjects)),
      ideas: [...new Set([...ideasNamedIn(library, row), ...ideasPictured(library, pins)])],
    });
  }
  return { images, keepPictures };
}
