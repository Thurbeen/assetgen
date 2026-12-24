import { takesOnlyStyle } from "../../project/rules.ts";
import type { Take } from "../../schema/references.ts";

export const MAX_STYLE_IMAGES = 3;

export type PinnedFile = { file: string; sha256: string };

export type StyleImage = PinnedFile & { name: string; takes: Take[]; note: string };

export type SubjectImage = PinnedFile & { name: string; colours: string[]; note: string };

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

type Drawn = { subjectImage?: SubjectImage; styleImages?: StyleImage[]; redrawnPose?: string | undefined };

const STYLE_SAMPLES_ONLY = "The reference images are style samples, not the subject.";

export const redrawsAReference = (prompt: string) => !prompt.includes(STYLE_SAMPLES_ONLY) && !takesOnlyStyle(prompt);

function styleClause(images: StyleImage[]): string {
  const samples = images.map(
    ({ takes, note }, at) =>
      `From image ${at + 1} take only the ${listed(takes.map((take) => TAKEN[take]))}${noted(note)}.`,
  );
  return [
    STYLE_SAMPLES_ONLY,
    ...samples,
    "Draw none of the objects, characters, text or layout they show: the only subject is the one described first.",
  ].join(" ");
}

const SUBJECT_GIVES: Take[] = ["palette", "shape"];

const SAME_FORM =
  ": the same silhouette, pose, number of legs and arms, body proportions, limb lengths, parts and features.";

const inAnotherPose = (pose: string) =>
  ` ${pose}. Keep its own build: the same head, body shape, thickness of the limbs, size of the hands and feet, parts and features.`;

const subjectClause = ({ colours, note }: SubjectImage, pose: string | undefined) =>
  `Redraw the figure of image 1${noted(note)}${pose ? inAnotherPose(pose) : SAME_FORM} Keep its colours in the same places${colours.length ? `: ${colours.join(", ")}` : ""}.`;

function detailClause(images: StyleImage[]): string {
  if (!images.length) return "";
  const samples = images.map(({ takes, note }, at) => {
    const lent = takes.filter((take) => !SUBJECT_GIVES.includes(take)).map((take) => TAKEN[take]);
    return `Image ${at + 2} is a swatch of materials: take from it only the ${listed([...lent, "level of detail", "finish"])}${noted(note)}.`;
  });
  return [...samples, "Draw none of the objects or shapes the swatches show, and none of their colours."].join(" ");
}

export function withReferenceClauses(prompt: string, { subjectImage, styleImages = [], redrawnPose }: Drawn): string {
  if (subjectImage)
    return [subjectClause(subjectImage, redrawnPose), prompt, detailClause(styleImages)].filter(Boolean).join(" ");
  return styleImages.length ? `${prompt} ${styleClause(styleImages)}` : prompt;
}

export const styleReferences = ({ subjectImage, styleImages = [] }: Drawn): Record<string, PinnedFile> =>
  Object.fromEntries(
    [...(subjectImage ? [subjectImage] : []), ...styleImages].map(({ name, file, sha256 }) => [name, { file, sha256 }]),
  );
