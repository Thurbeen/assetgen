import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ContractError, WHOLE_DOCUMENT } from "./contract.ts";
import {
  type Approval,
  type Approvals,
  type BatchManifest,
  type Coverage,
  type Manifest,
  type ManifestV1,
  type PaletteProposals,
  parseApprovals,
  parseBatchManifest,
  parseCoverage,
  parseManifestV1,
  parseManifestV2,
  parsePaletteProposals,
} from "./documents.ts";

export type StoredManifest = { contract: "v1"; manifest: ManifestV1 } | { contract: "v2"; manifest: Manifest };

export type NamedFile = { round: string; stage: string; file: string; sha256: string };

const MANIFEST = "manifest.json";
const PIPELINE = "_pipeline";

function readText(path: string): string {
  try {
    if (!statSync(path).isFile())
      throw new ContractError(path, [{ field: WHOLE_DOCUMENT, message: "is not a regular file" }]);
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof ContractError) throw error;
    throw new ContractError(path, [
      { field: WHOLE_DOCUMENT, message: `cannot be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}` },
    ]);
  }
}

function jsonIn(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ContractError(path, [{ field: WHOLE_DOCUMENT, message: `is not JSON: ${(error as Error).message}` }]);
  }
}

export const readJson = (path: string): unknown => jsonIn(readText(path), path);

export function readerThatChecksOnce<Document>(check: (value: unknown, path: string) => Document) {
  const textThatPassed = new Map<string, string>();
  return (path: string): Document => {
    const text = readText(path);
    const value = jsonIn(text, path);
    if (textThatPassed.get(path) === text) return value as Document;
    const document = check(value, path);
    textThatPassed.set(path, text);
    return document;
  };
}

const NO_FOLDER_THERE = "ENOTDIR";

function mayHoldManifest(folder: string): boolean {
  try {
    return lstatSync(join(folder, MANIFEST), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== NO_FOLDER_THERE;
  }
}

export class StoreUnreadable extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function storeEntries(store: string) {
  try {
    return readdirSync(store, { withFileTypes: true });
  } catch (error) {
    throw new StoreUnreadable((error as NodeJS.ErrnoException).code ?? String(error));
  }
}

export const holdsAnAsset = (store: string): boolean =>
  storeEntries(store).some((entry) => mayHoldManifest(join(store, entry.name)));

export function listAssets(store: string): string[] {
  return storeEntries(store)
    .filter((entry) => mayHoldManifest(join(store, entry.name)))
    .map((entry) => entry.name)
    .sort();
}

const declaredVersion = (document: unknown): unknown =>
  typeof document === "object" && document !== null && "version" in document ? document.version : undefined;

function parseManifest(document: unknown, path: string): StoredManifest {
  const version = declaredVersion(document);
  if (version === undefined) return { contract: "v1", manifest: parseManifestV1(document, path) };
  if (version === 2) return { contract: "v2", manifest: parseManifestV2(document, path) };
  throw new ContractError(path, [{ field: "/version", message: "must be 2, or absent for a version 1 manifest" }]);
}

export type ManifestsRead = { documents: Map<string, unknown>; checked: Map<string, StoredManifest> };

export const noManifestsRead = (): ManifestsRead => ({ documents: new Map(), checked: new Map() });

let sharedManifests: ManifestsRead | undefined;

export function readingManifestsOnce<T>(readAll: () => T, alreadyRead = noManifestsRead()): T {
  if (sharedManifests) return readAll();
  sharedManifests = alreadyRead;
  try {
    return readAll();
  } finally {
    sharedManifests = undefined;
  }
}

function readOnce<Value>(shared: Map<string, Value> | undefined, path: string, read: () => Value): Value {
  if (!shared) return read();
  if (!shared.has(path)) shared.set(path, read());
  return shared.get(path) as Value;
}

export function readManifestDocument(store: string, asset: string): unknown {
  const path = join(store, asset, MANIFEST);
  return readOnce(sharedManifests?.documents, path, () => readJson(path));
}

export const readManifest = (store: string, asset: string): StoredManifest =>
  readOnce(sharedManifests?.checked, join(store, asset, MANIFEST), () => checkedManifest(store, asset));

function checkedManifest(store: string, asset: string): StoredManifest {
  const path = join(store, asset, MANIFEST);
  const stored = parseManifest(readManifestDocument(store, asset), path);
  if (stored.manifest.id !== asset)
    throw new ContractError(path, [{ field: "/id", message: `must be the folder's name, ${asset}` }]);
  return stored;
}

export function namedFiles(stored: StoredManifest): NamedFile[] {
  const rounds: Record<
    string,
    { stages: Record<string, { files: Record<string, string> } | { outputs: Record<string, string> }> }
  > = stored.manifest.rounds;
  return Object.entries(rounds).flatMap(([round, { stages }]) =>
    Object.entries(stages).flatMap(([stage, record]) =>
      Object.entries("files" in record ? record.files : record.outputs).map(([file, sha256]) => ({
        round,
        stage,
        file,
        sha256,
      })),
    ),
  );
}

export function readApprovals(store: string): Approvals {
  const path = join(store, PIPELINE, "approvals.json");
  return parseApprovals(readJson(path), path);
}

export const decisionKey = (asset: string, round: string) => `${asset}\u0000${round}`;

export function latestDecisions(approvals: Approvals): Map<string, Approval> {
  const latest = new Map<string, Approval>();
  for (const entry of approvals.entries) latest.set(decisionKey(entry.asset, entry.round), entry);
  return latest;
}

export function readCoverage(store: string): Coverage {
  const path = join(store, PIPELINE, "coverage.json");
  return parseCoverage(readJson(path), path);
}

export function readPaletteProposals(store: string): PaletteProposals | undefined {
  const path = join(store, PIPELINE, "palette-proposals.json");
  return existsSync(path) ? parsePaletteProposals(readJson(path), path) : undefined;
}

function filesOf(dir: string, extension: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => entry.name)
    .sort();
}

export function readBatchManifests(store: string): { name: string; manifest: BatchManifest }[] {
  const dir = join(store, PIPELINE, "manifests");
  return filesOf(dir, ".json").map((file) => ({
    name: basename(file, ".json"),
    manifest: parseBatchManifest(readJson(join(dir, file)), join(dir, file)),
  }));
}

export function listLogs(store: string): string[] {
  return filesOf(join(store, PIPELINE, "logs"), ".log");
}
