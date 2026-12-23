import type { Take } from "../../schema/references.ts";

export const MAX_STYLE_IMAGES = 3;

export type PinnedFile = { file: string; sha256: string };

export type StyleImage = PinnedFile & { name: string; takes: Take[]; note: string };

const TAKEN: Record<Take, string> = {
  palette: "colours",
  shape: "shape language",
  material: "surface material",
  lighting: "lighting",
  motion: "sense of motion",
};

const listed = (words: string[]) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const noted = (note: string) => (note.trim() ? ` (${note.trim().replace(/[.!?]$/, "")})` : "");

export function withStyleClause(prompt: string, images: StyleImage[] = []): string {
  if (!images.length) return prompt;
  const samples = images.map(
    ({ takes, note }, at) =>
      `From image ${at + 1} take only the ${listed(takes.map((take) => TAKEN[take]))}${noted(note)}.`,
  );
  return [
    prompt,
    "The reference images are style samples, not the subject.",
    ...samples,
    "Draw none of the objects, characters, text or layout they show: the only subject is the one described first.",
  ].join(" ");
}

export const styleReferences = (images: StyleImage[] = []): Record<string, PinnedFile> =>
  Object.fromEntries(images.map(({ name, file, sha256 }) => [name, { file, sha256 }]));
