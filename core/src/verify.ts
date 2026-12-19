import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { ContractError } from "./contract.ts";
import { listAssets, type NamedFile, namedFiles, readManifest } from "./store.ts";
import { rootHolding } from "./bulk.ts";

export type FileProblem = { asset: string; round: string; stage: string; file: string; expected: string };

export type VerifyReport = {
  ok: boolean;
  store: string;
  assets: number;
  files: number;
  matched: number;
  mismatched: (FileProblem & { actual: string })[];
  missing: FileProblem[];
  unreadable: (FileProblem & { error: string })[];
  invalid: { asset: string; file: string; error: string }[];
};

const HASHES_AT_ONCE = 8;

export async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

type Reading = { sha256: string } | { missing: true } | { error: string };

const NOT_THERE = new Set(["ENOENT", "ENOTDIR"]);

async function readInside(folder: string, file: string): Promise<Reading> {
  try {
    const path = await realpath(join(folder, file));
    if (!path.startsWith((await realpath(folder)) + sep))
      return { error: `resolves outside its asset folder, to ${path}` };
    if (!(await stat(path)).isFile()) return { error: "not a regular file" };
    return { sha256: await sha256OfFile(path) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && NOT_THERE.has(code)) return { missing: true };
    return { error: code ?? String(error) };
  }
}

const assetFolderHolding = (store: string, asset: string, file: string): string =>
  join(rootHolding(store, `${asset}/${file}`), asset);

async function eachAtOnce<Item>(items: Item[], limit: number, work: (item: Item) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    for (let item = items[next++]; item !== undefined; item = items[next++]) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function verifyStore(store: string): Promise<VerifyReport> {
  const report: VerifyReport = {
    ok: true,
    store,
    assets: 0,
    files: 0,
    matched: 0,
    mismatched: [],
    missing: [],
    unreadable: [],
    invalid: [],
  };
  const named: (NamedFile & { asset: string })[] = [];
  for (const asset of listAssets(store)) {
    report.assets += 1;
    try {
      for (const file of namedFiles(readManifest(store, asset))) named.push({ ...file, asset });
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      report.invalid.push({ asset, file: `${asset}/manifest.json`, error: error.message });
    }
  }
  report.files = named.length;
  await eachAtOnce(named, HASHES_AT_ONCE, async ({ asset, round, stage, file, sha256: expected }) => {
    const reading = await readInside(assetFolderHolding(store, asset, file), file);
    if ("missing" in reading) report.missing.push({ asset, round, stage, file, expected });
    else if ("error" in reading) report.unreadable.push({ asset, round, stage, file, expected, error: reading.error });
    else if (reading.sha256 === expected) report.matched += 1;
    else report.mismatched.push({ asset, round, stage, file, expected, actual: reading.sha256 });
  });
  const inStoreOrder = (a: FileProblem, b: FileProblem) => `${a.asset}/${a.file}`.localeCompare(`${b.asset}/${b.file}`);
  report.mismatched.sort(inStoreOrder);
  report.missing.sort(inStoreOrder);
  report.unreadable.sort(inStoreOrder);
  report.ok =
    report.assets > 0 &&
    report.mismatched.length + report.missing.length + report.unreadable.length + report.invalid.length === 0;
  return report;
}

export function reportLines(report: VerifyReport): string[] {
  return [
    ...(report.assets === 0 ? [`no manifest found: ${report.store} holds no <asset>/manifest.json`] : []),
    ...report.invalid.map((i) => `invalid   ${i.error}`),
    ...report.unreadable.map(
      (u) => `unreadable  ${u.asset}/${u.file} (round ${u.round}, stage ${u.stage}): ${u.error}`,
    ),
    ...report.missing.map((m) => `missing   ${m.asset}/${m.file} (round ${m.round}, stage ${m.stage})`),
    ...report.mismatched.map(
      (m) =>
        `mismatch  ${m.asset}/${m.file} (round ${m.round}, stage ${m.stage}): manifest ${m.expected}, file ${m.actual}`,
    ),
    `${report.ok ? "ok" : "FAILED"}: ${report.assets} assets, ${report.files} files named, ${report.matched} match, ${report.mismatched.length} mismatched, ${report.missing.length} missing, ${report.unreadable.length} unreadable, ${report.invalid.length} invalid manifests`,
  ];
}
