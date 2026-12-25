import { createHash } from "node:crypto";
import { type Dirent, globSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import type { Config } from "./config.ts";

const JOBS = join("_pipeline", "jobs");
const PROGRESS = "progress.json";

function markOf(path: string): string {
  try {
    const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return [path, ino, size, mtimeNs, ctimeNs].join("\0");
  } catch (error) {
    return `${path}\0${(error as NodeJS.ErrnoException).code}`;
  }
}

function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

function linkedFolder(path: string): string | undefined {
  try {
    return statSync(path).isDirectory() ? realpathSync(path) : undefined;
  } catch {
    return undefined;
  }
}

function* marksOfJobs(jobs: string): Generator<string> {
  for (const { name } of entriesOf(jobs)) {
    yield markOf(join(jobs, name));
    yield markOf(join(jobs, name, PROGRESS));
  }
}

function* marksUnder(folder: string, linksFollowed = new Set<string>()): Generator<string> {
  for (const entry of entriesOf(folder)) {
    const path = join(folder, entry.name);
    const linked = entry.isSymbolicLink() ? linkedFolder(path) : undefined;
    const isFollowed = linked !== undefined && linksFollowed.has(linked);
    if (linked) linksFollowed.add(linked);
    if (entry.isDirectory() || (linked && !isFollowed))
      yield* path.endsWith(JOBS) ? marksOfJobs(path) : marksUnder(path, linksFollowed);
    else yield markOf(path);
  }
}

function* marksOutsideTheStore({ qa, progress, review }: Config): Generator<string> {
  for (const file of [qa.findings, progress.coverage, review.decisions]) if (file) yield markOf(file);
  if (progress.manifests) yield* marksUnder(progress.manifests);
  if (qa.reviewed) for (const file of globSync(qa.reviewed)) yield markOf(file);
}

function runnerWorks(store: string): boolean {
  try {
    return isHeld(runnerLockName(store));
  } catch {
    return false;
  }
}

export function signatureOf(config: Config): string {
  const signature = createHash("sha1").update(String(runnerWorks(config.store)));
  for (const root of [config.store, config.bulk]) {
    if (root) for (const mark of [markOf(root), ...marksUnder(root)]) signature.update(mark).update("\n");
  }
  for (const mark of marksOutsideTheStore(config)) signature.update(mark).update("\n");
  return signature.digest("hex");
}
