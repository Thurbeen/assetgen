import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { bulkRootOf } from "./bulk.ts";
import { sha256OfFileSync } from "./runner/file-hash.ts";
import { type NotedReview, readReviews } from "./runner/review-log.ts";
import { AnotherIsRecorded, withReviewsLocked } from "./runner/reviews-lock.ts";

type Copied = Pick<NotedReview, "asset" | "outputs" | "copied">;
export type CopiesTakenBack = { copies_removed: string[]; copies_left: { asset: string; reason: string }[] };

const isTheFile = (path: string, sha256: string | undefined) => existsSync(path) && sha256OfFileSync(path) === sha256;

const writtenAt = (path: string) => statSync(path, { bigint: true }).mtimeNs;

const isApprovedAgain = (store: string, path: string) =>
  readReviews(store).some(
    ({ asset, decision, outputs }) =>
      decision === "approved" && Object.keys(outputs).some((output) => `${asset}/${output}` === path),
  );

function whyItStays(store: string, path: string, sha256: string | undefined): string | undefined {
  const bulk = bulkRootOf(store);
  const copy = join(store, path);
  if (isApprovedAgain(store, path)) return "it is approved again";
  if (bulk === undefined) return "no bulk folder is given, so this may be the only one";
  if (!isTheFile(join(bulk, path), sha256)) return "the bulk folder does not have the same file now";
  if (writtenAt(join(bulk, path)) === writtenAt(copy)) return "it may be the same file as the one in the bulk folder";
  return isTheFile(copy, sha256) ? undefined : "it was changed since it was copied";
}

function whyItFailed(error: unknown): string {
  return error instanceof AnotherIsRecorded ? "another decision was being recorded" : (error as Error).message;
}

export function takeBackCopies(store: string, withdrawn: Copied[]): CopiesTakenBack {
  const taken: CopiesTakenBack = { copies_removed: [], copies_left: [] };
  const takeBack = (path: string, sha256: string | undefined): string | undefined => {
    if (!existsSync(join(store, path))) return undefined;
    const stays = whyItStays(store, path, sha256);
    if (stays) return stays;
    rmSync(join(store, path));
    taken.copies_removed.push(path);
    return undefined;
  };
  for (const { asset, outputs, copied = [] } of withdrawn)
    for (const path of copied) {
      let stays: string | undefined;
      try {
        stays = withReviewsLocked(store, () => takeBack(path, outputs[path.slice(asset.length + 1)]));
      } catch (error) {
        stays = whyItFailed(error);
      }
      if (stays) taken.copies_left.push({ asset, reason: `${path}: ${stays}` });
    }
  return taken;
}
