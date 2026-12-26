import type { Run, Step } from "./steps.ts";

type SeenStep = Pick<Step, "kind" | "stage" | "state" | "gate" | "notAsked">;
type SeenRun = Pick<Run, "state"> & { steps: SeenStep[] };

const ENDED = new Set<Run["state"]>(["refused", "stopped"]);

export const isUndecidedGate = (steps: SeenStep[], step: SeenStep): boolean =>
  step.kind === "gate" &&
  step.gate !== "checks" &&
  step.state === "queued" &&
  steps.some(({ kind, stage, state }) => kind === "stage" && stage === step.stage && state === "done");

const isUndecided = (run: SeenRun, step: SeenStep): boolean =>
  !ENDED.has(run.state) && isUndecidedGate(run.steps, step);

export const waitsInReview = (run: SeenRun, step: SeenStep): boolean =>
  step.notAsked === undefined && isUndecided(run, step);

export const waitsForAPerson = (run: SeenRun, step: SeenStep): boolean =>
  step.gate !== "qa" && waitsInReview(run, step);

export const isLeftOut = (run: SeenRun, step: SeenStep): boolean =>
  step.notAsked !== undefined && isUndecided(run, step);
