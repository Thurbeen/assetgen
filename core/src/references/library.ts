import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { writeFileAtomic, writeJsonAtomic } from "../runner/files.ts";
import { lock } from "../runner/lock.ts";
import { PIPELINE } from "../runner/pipeline-folder.ts";
import { Refusal } from "../runner/queue.ts";
import { type Picture, Reference, type ReferenceEdit, References, type Take } from "../schema/references.ts";
import { readJson } from "../store.ts";
import { followRenamedGroup } from "./proposals-file.ts";
import { EXTENSIONS, type Inspected, inspectImage } from "./images.ts";

export const LIBRARY_FILE = `${PIPELINE}/references.json`;
export const LIBRARY_FOLDER = `${PIPELINE}/references`;
export const MAX_REFERENCES = 500;
export const MAX_PINNED = 6;
export const DEFAULT_TAKES: Take[] = ["palette", "material", "lighting"];

const ID_DIGITS = 12;
const UNTITLED = "Untitled";

export const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export const referencePath = (store: string, file: string) => join(store, LIBRARY_FOLDER, file);

export function readLibrary(store: string): Reference[] {
  const path = join(store, LIBRARY_FILE);
  return existsSync(path) ? parse(References, readJson(path), path).entries : [];
}

const lockNameOf = (store: string) =>
  `thurcast-style-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

export async function changingStyle<Result>(store: string, change: () => Result | Promise<Result>): Promise<Result> {
  if (!existsSync(store)) throw new Refusal(`the store ${store} does not exist`);
  const held = await lock(lockNameOf(store), `process ${process.pid}`);
  try {
    return await change();
  } finally {
    await held.release();
  }
}

const save = (store: string, entries: Reference[]) =>
  writeJsonAtomic(
    join(store, LIBRARY_FILE),
    parse(References, { version: 1, entries } satisfies References, LIBRARY_FILE),
  );

const distinct = <Value>(values: Value[]) => [...new Set(values)];

function cleaned({ title, group, tags, takes, note, source }: ReferenceEdit): ReferenceEdit {
  return {
    ...(title === undefined ? {} : { title: title.trim() || UNTITLED }),
    ...(group === undefined ? {} : { group: group.trim() }),
    ...(note === undefined ? {} : { note: note.trim() }),
    ...(source === undefined ? {} : { source: source.trim() }),
    ...(takes === undefined ? {} : { takes: distinct(takes) }),
    ...(tags === undefined ? {} : { tags: distinct(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean)) }),
  };
}

const pinsLeft = (entries: Reference[]) => MAX_PINNED - entries.filter((entry) => entry.pinned).length;

function refuseOnePinTooMany(entries: Reference[]) {
  if (pinsLeft(entries) < 1)
    throw new Refusal(`${MAX_PINNED} entries are pinned already: unpin one first`, {
      code: "too-many-pinned",
      limit: MAX_PINNED,
    });
}

function edited(entries: Reference[], before: Reference, edit: ReferenceEdit): Reference {
  const state = edit.state ?? before.state;
  const pinned = edit.pinned ?? (state === "ready" && before.pinned);
  if (pinned && state !== "ready") throw new Refusal(`${before.title} is a draft: mark it ready before pinning it`);
  if (pinned && !before.picture)
    throw new Refusal(`${before.title} has no picture: only a picture can be pinned`, { code: "text-cannot-lead" });
  if (pinned && !before.pinned) refuseOnePinTooMany(entries);
  const after = parse(Reference, { ...before, ...cleaned(edit), state, pinned }, "the entry");
  if (state === "ready" && !after.picture && !after.note)
    throw new Refusal("a text idea needs its text before it is ready");
  if (state === "ready" && after.picture && !after.takes.length)
    throw new Refusal("say what to take from the picture before it is ready");
  return after;
}

type Limited = { draftsOnly?: boolean };

const personOnly = (what: string) => new Refusal(`only a person ${what}`, { code: "person-only" });

function refuseBeyondDrafts(before: Reference, edit: ReferenceEdit = {}) {
  if (edit.state !== undefined || edit.pinned !== undefined) throw personOnly("marks an entry ready or pins it");
  if (before.state !== "draft") throw personOnly(`changes an entry that is ready: ${before.title}`);
}

export type NewReference = ReferenceEdit & Limited & { bytes?: Uint8Array; asset?: string; by: string };
export type Added = Reference & { duplicate?: true };

const kindOf = (asset: string | undefined, picture: Inspected | undefined): Reference["kind"] =>
  !picture ? "text" : asset ? "asset" : picture.frames > 1 ? "gif" : "image";

function pictureAt(id: string, sha256: string, { stills, ...image }: Inspected): Picture {
  return {
    ...image,
    file: `${id}/original.${EXTENSIONS[image.type]}`,
    sha256,
    stills: stills.map((bytes, at) => ({ file: `${id}/still-${at + 1}.png`, sha256: sha256Of(bytes) })),
  };
}

export async function addReference(store: string, added: NewReference): Promise<Added> {
  const { bytes, asset, by } = added;
  const image = bytes && (await inspectImage(bytes));
  const sha256 = bytes && sha256Of(bytes);
  const id = sha256?.slice(0, ID_DIGITS) ?? randomBytes(ID_DIGITS / 2).toString("hex");
  return changingStyle(store, () => {
    const entries = readLibrary(store);
    const same = entries.find((entry) => sha256 !== undefined && entry.picture?.sha256 === sha256);
    if (same) return { ...same, duplicate: true };
    if (entries.some((entry) => entry.id === id)) throw new Refusal(`another entry already has the id ${id}`);
    if (entries.length >= MAX_REFERENCES)
      throw new Refusal(`the library holds ${MAX_REFERENCES} entries already: remove some first`, {
        code: "library-full",
        limit: MAX_REFERENCES,
      });
    const picture = image && sha256 ? pictureAt(id, sha256, image) : undefined;
    const blank: Reference = {
      id,
      title: UNTITLED,
      kind: kindOf(asset, image),
      state: "draft",
      group: "",
      tags: [],
      takes: picture ? DEFAULT_TAKES : [],
      note: "",
      source: asset ? `asset ${asset}` : "",
      ...(picture ? { picture } : {}),
      pinned: false,
      added_at: new Date().toISOString(),
      added_by: by,
    };
    if (added.draftsOnly) refuseBeyondDrafts(blank, added);
    const reference = edited(entries, blank, added);
    if (bytes && image && picture) {
      writeFileAtomic(referencePath(store, picture.file), bytes);
      for (const [at, still] of picture.stills.entries())
        writeFileAtomic(referencePath(store, still.file), image.stills[at] as Uint8Array);
    }
    save(store, [...entries, reference]);
    return reference;
  });
}

const found = (entries: Reference[], id: string): Reference => {
  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry) throw new Refusal(`no entry ${id} in the library`, { code: "not-found" });
  return entry;
};

export const editReference = (
  store: string,
  id: string,
  edit: ReferenceEdit,
  { draftsOnly }: Limited = {},
): Promise<Reference> =>
  changingStyle(store, () => {
    const entries = readLibrary(store);
    const before = found(entries, id);
    if (draftsOnly) refuseBeyondDrafts(before, edit);
    const after = edited(entries, before, edit);
    save(
      store,
      entries.map((entry) => (entry.id === id ? after : entry)),
    );
    return after;
  });

export const removeReference = (
  store: string,
  id: string,
  { draftsOnly }: Limited = {},
): Promise<{ removed: string }> =>
  changingStyle(store, () => {
    const entries = readLibrary(store);
    const before = found(entries, id);
    if (draftsOnly) refuseBeyondDrafts(before);
    save(
      store,
      entries.filter((entry) => entry.id !== id),
    );
    rmSync(referencePath(store, id), { recursive: true, force: true });
    return { removed: id };
  });

export const renameGroup = (
  store: string,
  from: string,
  to: string,
  { draftsOnly }: Limited = {},
): Promise<{ group: string; entries: number }> =>
  changingStyle(store, () => {
    const entries = readLibrary(store);
    const group = to.trim();
    const members = entries.filter((entry) => entry.group === from);
    if (!from || !members.length) throw new Refusal(`no group ${from} in the library`, { code: "not-found" });
    if (draftsOnly) for (const member of members) refuseBeyondDrafts(member);
    followRenamedGroup(store, from, group);
    save(
      store,
      entries.map((entry) => (entry.group === from ? { ...entry, group } : entry)),
    );
    return { group, entries: members.length };
  });

export function groupsOf(entries: Reference[]): { name: string; entries: number }[] {
  const counts = new Map<string, number>();
  for (const { group } of entries) if (group) counts.set(group, (counts.get(group) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, entries: count }));
}

export function referenceFile(store: string, id: string, name: string): { path: string; type: string } | undefined {
  const picture = readLibrary(store).find((candidate) => candidate.id === id)?.picture;
  if (!picture) return undefined;
  if (name === "original") return { path: referencePath(store, picture.file), type: picture.type };
  const still = picture.stills.find(({ file }) => file === `${id}/${name}`);
  return still && { path: referencePath(store, still.file), type: "image/png" };
}
