import { type Planned, undecidedIn } from "../../core/src/asked-steps.ts";
import { keptVersion } from "../../core/src/current-version.ts";
import { jobsOf } from "../../core/src/queued-work.ts";
import { modelSteps } from "../../core/src/result-type.ts";
import { isSameStep, type StepOfRound, whatReviewAsks } from "../../core/src/review-asks.ts";
import { keepingHashesOfUnchangedFiles } from "../../core/src/runner/file-hash.ts";
import { applyReviews, loadManifest, readReviews, withItsOwnRecords } from "../../core/src/runner/plan.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { willMakeAModel } from "../../core/src/two-decisions.ts";
import { type AssetVersion, versionsOf } from "../../core/src/versions.ts";
import type { Placed } from "./standing.ts";
import type { steps } from "./steps.ts";

type Report = ReturnType<typeof steps>;

export const makesAModelIn = (assets: Report["assets"]) => {
  const makers = modelSteps(assets);
  return (stage: string) => makers.has(stage) || willMakeAModel(stage);
};

const asIfMade = (versions: AssetVersion[], failed: StepOfRound, file: string): AssetVersion[] =>
  versions.map((version) => ({
    ...version,
    steps: version.steps.map((step) =>
      isSameStep(failed)(step) && !Object.keys(step.record.outputs).length
        ? { ...step, record: { ...step.record, outputs: { [file]: "" } } }
        : step,
    ),
  }));

export function asksAboutFailed(store: string, { runner, assets }: Report): (failed: Placed) => boolean {
  if (!runner) return () => true;
  const makesAModel = makesAModelIn(assets);
  const reviews = Map.groupBy(readReviews(store), ({ asset }) => asset);
  const entries = new Map(readQueue(store).map((entry) => [entry.batch.name, entry]));
  const runsOf = new Map(assets.map(({ id, runs }) => [id, runs]));
  const read = (asset: string) => {
    const stored = loadManifest(store, asset);
    if (!stored) return undefined;
    const manifest = withItsOwnRecords(stored);
    const { decisions } = applyReviews(store, new Map([[asset, manifest]]), reviews.get(asset) ?? []);
    const planned = (runsOf.get(asset) ?? []).flatMap(({ batch, state }): Planned[] => {
      const entry = entries.get(batch);
      if (!entry) return [];
      return [{ ...entry, plans: state === "refused" ? [] : jobsOf(store, entry, manifest, decisions) }];
    });
    return {
      versions: versionsOf(manifest),
      undecided: undecidedIn(store, manifest, planned, decisions),
      kept: keptVersion(store, asset)?.version,
    };
  };
  const known = new Map<string, ReturnType<typeof read>>();
  return ({ asset, run, step }) => {
    if (!known.has(asset))
      known.set(
        asset,
        keepingHashesOfUnchangedFiles(() => read(asset)),
      );
    const found = known.get(asset);
    if (!found) return true;
    const failed = { round: step.round ?? run.round, stage: step.stage };
    const versions = asIfMade(found.versions, failed, makesAModel(step.stage) ? "model.glb" : "picture.png");
    const waiting = [...found.undecided.waiting, failed];
    return whatReviewAsks(asset, versions, { ...found.undecided, waiting }, found.kept).asks.some(isSameStep(failed));
  };
}
