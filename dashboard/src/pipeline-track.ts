import type { BatchPath, PathBatch, PathStep } from "../../core/src/paths.ts";
import { assetsAtSteps, countAtSteps } from "../../core/src/paths.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import type { Config } from "./config.ts";
import { Refused } from "./review.ts";
import { batchPaths, firstLine } from "./status.ts";
import { reportOf, workflowGraph } from "./steps.ts";

export type TrackStep = Omit<PathStep, "needs" | "shown">;
export type TrackPath = Pick<BatchPath, "id" | "label" | "approval"> & { steps: TrackStep[] };
export type Track = {
  pipelineVersion: number;
  paths: TrackPath[];
  here: Record<string, number>;
  running: number;
  finished: number;
  blocked: number;
  failed: number;
  refused: number;
  problemBatches: number;
  firstProblems: Problem[];
};
type Problem = Pick<PathBatch, "name" | "title" | "standing" | "reason" | "failure">;

const PROBLEMS_SHOWN = 3;

const trackStep = ({ needs: _needs, shown: _shown, ...step }: PathStep): TrackStep => step;

export const countRefused = (batches: Pick<PathBatch, "standing">[]) =>
  batches.filter(({ standing }) => standing === "refused").length;

const isProblem = ({ failure, standing }: PathBatch) => failure !== undefined || standing === "refused";

export const problemOf = ({ name, title, standing, reason, failure }: Problem): Problem => ({
  name,
  title,
  standing,
  ...(reason === undefined ? {} : { reason: firstLine(reason) }),
  ...(failure ? { failure: { ...failure, error: firstLine(failure.error) } } : {}),
});

export function trackOf(config: Config): Track {
  const { paths, answers } = batchPaths(config);
  const problems = paths.flatMap(({ batches }) => batches).filter(isProblem);
  const { version, pipeline } = pipelineOf(config.store, config.project);
  const report = reportOf(config);
  return {
    pipelineVersion: version,
    here: Object.fromEntries(pipeline.stages.map(({ id, steps }) => [id, countAtSteps(report, steps)])),
    paths: paths.map(({ id, label, approval, steps }) => ({
      id,
      label,
      ...(approval ? { approval } : {}),
      steps: steps.map(trackStep),
    })),
    running: answers.running.jobs,
    finished: answers.finished.assets,
    blocked: answers.blocked,
    failed: answers.failed,
    refused: countRefused(problems),
    problemBatches: problems.length,
    firstProblems: problems.slice(0, PROBLEMS_SHOWN).map(problemOf),
  };
}

function assetsAtStage(config: Config, id: string) {
  const stage = pipelineOf(config.store, config.project).pipeline.stages.find((candidate) => candidate.id === id);
  if (!stage) throw new Refused(404, `no stage ${id} in this project's pipeline`);
  return { id, assets: assetsAtSteps(reportOf(config), stage.steps).map(({ asset }) => asset) };
}

export function graphAsked(config: Config, query: URLSearchParams) {
  const row = query.get("row");
  return row === null ? workflowGraph(config) : assetsAtStage(config, row);
}
