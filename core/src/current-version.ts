import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { NAME } from "./compat.ts";
import { parse } from "./contract.ts";
import { decidedBy } from "./decided-by.ts";
import { own, writeJsonAtomic } from "./runner/files.ts";
import { recordEvent } from "./runner/journal.ts";
import { lock } from "./runner/lock.ts";
import { assertRunnerStore, PIPELINE } from "./runner/queue.ts";
import { CurrentVersions, type KeptVersion } from "./schema/current.ts";
import { readJson, readManifest } from "./store.ts";
import { type AssetVersion, type VersionStep, versionsOf } from "./versions.ts";

const currentPath = (store: string) => join(store, PIPELINE, "current.json");

type Kept = CurrentVersions["assets"];

const lastRead = new Map<string, { mark: string; kept: Kept }>();

export function keptVersions(store: string): Kept {
  const path = currentPath(store);
  if (!existsSync(path)) return {};
  const { ino, size, mtimeNs } = statSync(path, { bigint: true });
  const mark = [ino, size, mtimeNs].join("/");
  const known = lastRead.get(path);
  if (known?.mark === mark) return known.kept;
  const kept = parse(CurrentVersions, readJson(path), path).assets;
  lastRead.set(path, { mark, kept });
  return kept;
}

export const keptVersion = (store: string, asset: string): KeptVersion | undefined => own(keptVersions(store), asset);

export const sessionNamed = (session: string | undefined) => (session === undefined ? undefined : `session ${session}`);

export const keptBy = ({ kept_by, session }: Pick<KeptVersion, "kept_by" | "session">): string =>
  session === undefined ? kept_by : decidedBy(sessionNamed(session));

export function keptSteps(store: string, asset: string): VersionStep[] | undefined {
  const kept = keptVersion(store, asset);
  if (!kept) return undefined;
  const stored = readManifest(store, asset);
  if (stored.contract === "v1") return undefined;
  return versionsOf(stored.manifest).find(({ number }) => number === kept.version)?.steps;
}

export const versionToOpen = (store: string, asset: string, versions: AssetVersion[]): AssetVersion | undefined =>
  versions.find(({ number }) => number === keptVersion(store, asset)?.version) ?? versions.at(-1);

const lockNameOf = (store: string) =>
  `${NAME}-current-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

export async function changingCurrent<Result>(store: string, change: () => Result): Promise<Result> {
  assertRunnerStore(store);
  const held = await lock(lockNameOf(store), `process ${process.pid}`);
  try {
    return change();
  } finally {
    await held.release();
  }
}

function save(store: string, assets: Kept) {
  const document = { schema: 1, assets } satisfies CurrentVersions;
  const path = currentPath(store);
  writeJsonAtomic(path, parse(CurrentVersions, document, path));
}

type Change = { version: number | null; was: number | null; by: string };

function note(store: string, asset: string, data: Change) {
  const type = `${NAME}.asset.current`;
  recordEvent(store, {
    type,
    subject: asset,
    key: [asset, "current", new Date().toISOString(), process.hrtime.bigint()].join("/"),
    correlation: asset,
    data,
  });
}

export function keepVersion(store: string, asset: string, asked: Omit<KeptVersion, "kept_at">) {
  save(store, { ...keptVersions(store), [asset]: { ...asked, kept_at: new Date().toISOString() } });
  note(store, asset, { version: asked.version, was: asked.was, by: keptBy(asked) });
}

export function followNewest(store: string, asset: string, { was, by }: Pick<Change, "was" | "by">) {
  const { [asset]: _kept, ...others } = keptVersions(store);
  save(store, others);
  note(store, asset, { version: null, was, by });
}
