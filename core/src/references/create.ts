import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { kindOf, type ProjectConfig, usualPose } from "../project/index.ts";
import { copyFileAtomic, writeFileAtomic } from "../runner/files.ts";
import { addToQueue, assertRunnerStore, readQueue, Refusal } from "../runner/queue.ts";
import { NAME_PATTERN } from "../schema/common.ts";
import type { NewAsset, Picture, Reference, SubjectPose } from "../schema/references.ts";
import { PREVIEW_STAGE } from "../designs.ts";
import type { Batch } from "../runner/schema.ts";
import { previewBatch } from "../workers/klein/designs.ts";
import { PROMPT_TOKENS, promptTokens } from "../workers/klein/length.ts";
import type { KleinParams } from "../workers/klein/schema.ts";
import type { KleinAsset } from "../workers/klein/index.ts";
import { holdsAnAsset } from "../store.ts";
import { MAX_STYLE_IMAGES, type StyleImage, type SubjectImage } from "../workers/klein/style.ts";
import { subjectColours } from "./colours.ts";
import { inForce, readDirections, styleAroundASubject, styleInForce } from "./direction.ts";
import { changingStyle, readLibrary, referencePath, sha256Of } from "./library.ts";
import { readProposals } from "./proposals-file.ts";
import { swatchOf } from "./swatch.ts";

const COPIES = "references";
const FIRST_ROUND = "r1";
const DEFAULT_SEED = 1;

export type Created = { asset: string; batch: string; direction: number | null; entries: string[]; missing: string[] };

type Usable = Reference & { picture: Picture };

const isUsable = (entry: Reference): entry is Usable => entry.state === "ready" && entry.picture !== undefined;

export function leadingEntries(store: string): string[] {
  const library = readLibrary(store);
  const direction = inForce(readDirections(store));
  if (!direction) return [];
  return direction.references
    .filter(({ id, sha256 }) =>
      library.some((entry) => entry.id === id && isUsable(entry) && entry.picture.sha256 === sha256),
    )
    .map(({ id }) => id)
    .slice(0, MAX_STYLE_IMAGES);
}

export function missingForStyle(store: string): string[] {
  const library = readLibrary(store);
  const ready = library.filter(({ state }) => state === "ready");
  const direction = inForce(readDirections(store));
  return [
    ...(library.length === 0 ? ["no idea yet"] : []),
    ...(library.length > 0 && ready.length === 0 ? ["every idea is still a draft"] : []),
    ...(direction ? [] : ["no artistic direction is confirmed: the project's own style text is used"]),
  ];
}

type Link = { asset: string; entry: string; by: string };

const linksIn = (store: string, queue: ReturnType<typeof readQueue>): Link[] =>
  readProposals(store, queue).flatMap(({ state, asset, entries, proposed_by: by }) =>
    state === "created" && asset !== undefined ? entries.map((entry) => ({ asset, entry, by })) : [],
  );

export type Origin = {
  drawn: boolean;
  direction: number | null;
  subject: string | null;
  pose: SubjectPose | null;
  entries: { id: string; title?: string; linked_by?: string }[];
};

export function originOf(store: string, asset: string): Origin | null {
  const queue = readQueue(store);
  const brief = queue.flatMap(({ batch }) => batch.assets).find(({ id, brief: found }) => id === asset && found)?.brief;
  const drawnFrom = brief?.entries ?? [];
  const linked = linksIn(store, queue)
    .filter((link) => link.asset === asset && !drawnFrom.includes(link.entry))
    .filter(({ entry }, at, links) => links.findIndex((link) => link.entry === entry) === at);
  if (!brief && !linked.length) return null;
  const library = readLibrary(store);
  return {
    drawn: brief !== undefined,
    direction: brief?.direction ?? null,
    subject: brief?.subject ?? null,
    pose: brief?.pose ?? null,
    entries: [...drawnFrom.map((entry) => ({ entry, by: undefined })), ...linked].map(({ entry: id, by }) => {
      const title = library.find((entry) => entry.id === id)?.title;
      return { id, ...(title === undefined ? {} : { title }), ...(by === undefined ? {} : { linked_by: by }) };
    }),
  };
}

export type DrawnAs = Pick<NewAsset, "subject" | "pose">;

export const drawnAs = (store: string): Map<string, DrawnAs> =>
  new Map(
    readQueue(store).flatMap(({ batch }) =>
      batch.assets.flatMap(({ id, brief }) =>
        brief?.subject ? [[id, { subject: brief.subject, ...(brief.pose ? { pose: brief.pose } : {}) }] as const] : [],
      ),
    ),
  );

export const madeWith = (store: string, asset: string, project: ProjectConfig): boolean =>
  readQueue(store).some(
    ({ batch }) => batch.project === project.name && batch.assets.some(({ id, brief }) => id === asset && brief),
  );

export const hasAssets = (store: string): boolean =>
  readQueue(store).some(({ batch }) => batch.assets.length > 0) || holdsAnAsset(store);

export type Use = { asset: string; linked_by?: string };

export function usesByEntry(store: string): Map<string, Use[]> {
  const uses = new Map<string, Map<string, Use>>();
  const note = (entry: string, use: Use) => {
    const known = uses.get(entry) ?? new Map<string, Use>();
    if (!known.has(use.asset)) known.set(use.asset, use);
    uses.set(entry, known);
  };
  const queue = readQueue(store);
  for (const { batch } of queue)
    for (const { id: asset, brief } of batch.assets) for (const entry of brief?.entries ?? []) note(entry, { asset });
  for (const { asset, entry, by } of linksIn(store, queue)) note(entry, { asset, linked_by: by });
  return new Map([...uses].map(([entry, assets]) => [entry, [...assets.values()]]));
}

export const withSubject = (ids: string[], subject: string | undefined): string[] =>
  subject ? [...new Set([subject, ...ids])] : ids;

export function planned(library: Reference[], ids: string[], subject?: string): Reference[] {
  const entries = [...new Set(withSubject(ids, subject))].map((id) => {
    const entry = library.find((candidate) => candidate.id === id);
    if (!entry) throw new Refusal(`no entry ${id} in the library`);
    return entry;
  });
  const named = entries.find(({ id }) => id === subject);
  if (named && !named.picture)
    throw new Refusal(`${named.title} (${named.id}) has no picture: only a picture can be the subject`);
  if (entries.filter(({ picture }) => picture).length > MAX_STYLE_IMAGES)
    throw new Refusal(`an image is drawn from at most ${MAX_STYLE_IMAGES} pictures: choose fewer`);
  return entries;
}

export function refuseDrafts(entries: Reference[], row?: string) {
  const draft = entries.find(({ state }) => state !== "ready");
  if (draft)
    throw new Refusal(
      `${row === undefined ? "" : `${row}: `}${draft.title} (${draft.id}) is a draft: mark it ready to use it`,
    );
}

type Sample = { entry: Usable; still: Picture["stills"][number]; at: number };

function samplesOf(entries: Usable[], subject: string | undefined): Sample[] {
  const first = entries.flatMap((entry) => entry.picture.stills.slice(0, 1).map((still) => ({ entry, still, at: 1 })));
  const more = entries
    .filter(({ id }) => id !== subject)
    .flatMap((entry) => entry.picture.stills.slice(1).map((still, index) => ({ entry, still, at: index + 2 })));
  return [...first, ...more].slice(0, MAX_STYLE_IMAGES);
}

const copyName = ({ entry, at }: Sample) => `${COPIES}/${entry.id}-${at}.png`;

const styleImageOf = (sample: Sample): StyleImage => ({
  name: copyName(sample),
  file: copyName(sample),
  sha256: sample.still.sha256,
  takes: sample.entry.takes,
  note: sample.entry.note,
});

async function subjectImageOf(store: string, sample: Sample): Promise<SubjectImage> {
  const colours = await subjectColours(referencePath(store, sample.still.file));
  const { takes: _lent, ...pinned } = styleImageOf(sample);
  return { ...pinned, colours: colours.map(({ name, hex }) => `${name} ${hex}`) };
}

type Swatch = { image: StyleImage; bytes: Uint8Array };

async function swatchFrom(store: string, sample: Sample): Promise<Swatch> {
  const bytes = await swatchOf(referencePath(store, sample.still.file));
  const file = copyName(sample).replace(/\.png$/, "-swatch.png");
  return { image: { ...styleImageOf(sample), name: file, file, sha256: sha256Of(bytes) }, bytes };
}

const copyInto = (store: string, asset: string, sample: Sample) =>
  copyFileAtomic(referencePath(store, sample.still.file), join(store, asset, copyName(sample)));

const batchNameOf = (asset: string) => `previews-${asset}`;

const holdsMoreThanCopies = (store: string, id: string) =>
  existsSync(join(store, id)) &&
  (!statSync(join(store, id)).isDirectory() || readdirSync(join(store, id)).some((name) => name !== COPIES));

function refuseALongPrompt(batch: Batch) {
  const params = batch.assets[0]?.params[PREVIEW_STAGE] as KleinParams;
  const over = Math.max(...params.draws.map(({ prompt }) => promptTokens(prompt))) - PROMPT_TOKENS;
  if (over > 0)
    throw new Refusal(
      `the prompt is about ${over} words or signs too long for the image model: shorten the asset's description, the notes of its pictures or the direction`,
      { code: "too-long" },
    );
}

function refuseABadName(store: string, id: string) {
  if (!new RegExp(NAME_PATTERN).test(id))
    throw new Refusal("the asset's name takes letters, digits, dot, underscore, plus and hyphen");
  const queue = readQueue(store);
  if (queue.some((entry) => entry.batch.assets.some((asset) => asset.id === id)) || holdsMoreThanCopies(store, id))
    throw new Refusal(`the asset ${id} already exists: ask for a redo, or pick another name`);
  if (queue.some((entry) => entry.batch.name === batchNameOf(id)))
    throw new Refusal(`the batch ${batchNameOf(id)} is already in the queue for another asset: pick another name`);
}

export function refusingInWords<Result>(work: () => Result): Result {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && !(error instanceof Refusal)) throw new Refusal(error.message);
    throw error;
  }
}

function leadingWith(store: string, subject: string | undefined): string[] {
  const leading = leadingEntries(store).filter((id) => id !== subject);
  return subject ? leading.slice(0, MAX_STYLE_IMAGES - 1) : leading;
}

export function poseOf(
  project: ProjectConfig,
  { id, kind, subject, pose }: Pick<NewAsset, "id" | "kind" | "subject" | "pose">,
): SubjectPose | undefined {
  const usual = usualPose(project, { id, kind });
  if (pose && !usual) throw new Refusal(`an asset of the kind ${kind} has no pose to choose`);
  if (pose && !subject) throw new Refusal("only an asset with a subject has a pose to choose: name its subject");
  return subject ? (pose ?? usual) : undefined;
}

export async function createWhileHeld(store: string, project: ProjectConfig, asked: NewAsset): Promise<Created> {
  assertRunnerStore(store);
  refuseABadName(store, asked.id);
  if (!asked.prompt.trim()) throw new Refusal("the asset needs a prompt: say what it is");
  refusingInWords(() => kindOf(project, asked.kind));
  const pose = poseOf(project, asked);
  const confirmed = inForce(readDirections(store));
  const subject = asked.subject || undefined;
  const entries = planned(readLibrary(store), asked.entries ?? leadingWith(store, subject), subject);
  refuseDrafts(entries);
  const samples = samplesOf(entries.filter(isUsable), subject);
  const form = subject ? samples[0] : undefined;
  const others = form ? samples.slice(1) : samples;
  const swatches = form ? await Promise.all(others.map((sample) => swatchFrom(store, sample))) : [];
  const asset: KleinAsset = {
    id: asked.id,
    kind: asked.kind,
    prompt: asked.prompt.trim(),
    seed: asked.seed ?? DEFAULT_SEED,
    ...(subject ? styleAroundASubject : styleInForce)(project, confirmed),
    ...(entries.length ? { entries: entries.map(({ id }) => id) } : {}),
    ...(subject ? { subject } : {}),
    ...(pose ? { pose } : {}),
    ...(form ? { subjectImage: await subjectImageOf(store, form) } : {}),
    styleImages: form ? swatches.map(({ image }) => image) : others.map(styleImageOf),
  };
  const batch = refusingInWords(() =>
    previewBatch({
      name: batchNameOf(asked.id),
      project: project.name,
      round: FIRST_ROUND,
      profile: project,
      assets: [asset],
      ...(asked.designs === undefined ? {} : { designs: asked.designs }),
    }),
  );
  refuseALongPrompt(batch);
  for (const sample of form ? [form] : others) copyInto(store, asked.id, sample);
  for (const { image, bytes } of swatches) writeFileAtomic(join(store, asked.id, image.file), bytes);
  const queued = addToQueue(store, batch, `the new asset ${asked.id}`);
  return {
    asset: asked.id,
    batch: queued.batch.name,
    direction: confirmed?.version ?? null,
    entries: entries.map(({ id }) => id),
    missing: missingForStyle(store),
  };
}

export const createAsset = (store: string, project: ProjectConfig, asked: NewAsset): Promise<Created> =>
  changingStyle(store, () => createWhileHeld(store, project, asked));
