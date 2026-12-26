import { existsSync, lstatSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bulkRootOf } from "./bulk.ts";
import { sha256OfFileSync } from "./runner/file-hash.ts";
import { type NotedReview, readReviews } from "./runner/review-log.ts";
import { AnotherIsRecorded, withReviewsLocked } from "./runner/reviews-lock.ts";

type Copied = Pick<NotedReview, "asset" | "outputs" | "copied">;
export type CopiesTakenBack = { copies_removed: string[]; copies_left: { asset: string; reason: string }[] };

const isTheFile = (path: string, sha256: string | undefined) => existsSync(path) && sha256OfFileSync(path) === sha256;

const asideOf = (copy: string) => `${copy}.being-removed`;

function putBackWhatAStoppedUndoMoved(copy: string, sha256: string | undefined) {
  if (!existsSync(asideOf(copy))) return;
  if (!existsSync(copy)) renameSync(asideOf(copy), copy);
  else if (lstatSync(copy).isFile() && isTheFile(copy, sha256) && isTheFile(asideOf(copy), sha256))
    rmSync(asideOf(copy));
}

function canStillBeRead(path: string, sha256: string | undefined): boolean {
  try {
    return isTheFile(path, sha256);
  } catch {
    return false;
  }
}

function removeUnlessItIsTheOnlyFile(copy: string, original: string, sha256: string | undefined): string | undefined {
  renameSync(copy, asideOf(copy));
  const isOneFolder = existsSync(asideOf(original));
  if (!isOneFolder && canStillBeRead(original, sha256)) {
    rmSync(asideOf(copy));
    return undefined;
  }
  renameSync(asideOf(copy), copy);
  return "both folders lead to this one file";
}

const isApprovedAgain = (store: string, path: string) =>
  readReviews(store).some(
    ({ asset, decision, outputs }) =>
      decision === "approved" && Object.keys(outputs).some((output) => `${asset}/${output}` === path),
  );

function removeCopy(store: string, path: string, sha256: string | undefined): string | undefined {
  const bulk = bulkRootOf(store);
  const copy = join(store, path);
  if (isApprovedAgain(store, path)) return "it is approved again";
  if (bulk === undefined) return "no bulk folder is given, so this may be the only one";
  if (!isTheFile(join(bulk, path), sha256)) return "the bulk folder does not have the same file now";
  if (!isTheFile(copy, sha256)) return "it was changed since it was copied";
  if (existsSync(asideOf(copy))) return "a file that an earlier undo moved aside is still there and is not the same";
  return removeUnlessItIsTheOnlyFile(copy, join(bulk, path), sha256);
}

function whyItFailed(error: unknown): string {
  return error instanceof AnotherIsRecorded ? "another decision was being recorded" : (error as Error).message;
}

function whatIsAside(copy: string): string {
  if (!existsSync(asideOf(copy))) return "";
  return existsSync(copy)
    ? `; ${asideOf(copy)} is beside it`
    : `; it is at ${asideOf(copy)} now, and the same undo puts it back first`;
}

export function takeBackCopies(store: string, withdrawn: Copied[]): CopiesTakenBack {
  const taken: CopiesTakenBack = { copies_removed: [], copies_left: [] };
  const takeBack = (path: string, sha256: string | undefined): string | undefined => {
    putBackWhatAStoppedUndoMoved(join(store, path), sha256);
    if (!existsSync(join(store, path))) return undefined;
    const stays = removeCopy(store, path, sha256);
    if (!stays) taken.copies_removed.push(path);
    return stays;
  };
  for (const { asset, outputs, copied = [] } of withdrawn)
    for (const path of copied) {
      let stays: string | undefined;
      try {
        stays = withReviewsLocked(store, () => takeBack(path, outputs[path.slice(asset.length + 1)]));
      } catch (error) {
        stays = whyItFailed(error);
      }
      if (stays) taken.copies_left.push({ asset, reason: `${path}: ${stays}${whatIsAside(join(store, path))}` });
    }
  return taken;
}
