import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bulkRootOf } from "./bulk.ts";
import { sha256OfFileSync } from "./runner/file-hash.ts";
import { type NotedReview, readReviews } from "./runner/review-log.ts";
import { withReviewsLocked } from "./runner/reviews-lock.ts";

type Copied = Pick<NotedReview, "asset" | "outputs" | "copied">;
export type CopiesTakenBack = { copies_removed: string[]; copies_left: { asset: string; reason: string }[] };

const isTheFile = (path: string, sha256: string | undefined) => existsSync(path) && sha256OfFileSync(path) === sha256;

function whyItStays(store: string, path: string, sha256: string | undefined): string | undefined {
  const bulk = bulkRootOf(store);
  if (bulk === undefined) return "no bulk folder is given, so this may be the only one";
  if (!isTheFile(join(bulk, path), sha256)) return "the bulk folder no longer has it";
  return isTheFile(join(store, path), sha256) ? undefined : "it was changed since it was copied";
}

const isApprovedAgain = (store: string, path: string) =>
  readReviews(store).some(
    ({ asset, decision, outputs }) =>
      decision === "approved" && Object.keys(outputs).some((output) => `${asset}/${output}` === path),
  );

export function takeBackCopies(store: string, withdrawn: Copied[]): CopiesTakenBack {
  const taken: CopiesTakenBack = { copies_removed: [], copies_left: [] };
  const takeBack = (asset: string, path: string, sha256: string | undefined) => {
    if (!existsSync(join(store, path)) || isApprovedAgain(store, path)) return;
    const stays = whyItStays(store, path, sha256);
    if (stays) {
      taken.copies_left.push({ asset, reason: `${path}: ${stays}` });
      return;
    }
    rmSync(join(store, path));
    taken.copies_removed.push(path);
  };
  for (const { asset, outputs, copied = [] } of withdrawn)
    for (const path of copied)
      try {
        withReviewsLocked(store, () => takeBack(asset, path, outputs[path.slice(asset.length + 1)]));
      } catch (error) {
        taken.copies_left.push({ asset, reason: `${path}: ${(error as Error).message}` });
      }
  return taken;
}
