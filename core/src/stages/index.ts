import type { JobResult } from "../documents.ts";
import type { JobRun } from "../runner/transport.ts";

export type InProcessStage = (run: JobRun) => Promise<JobResult>;

export const IN_PROCESS_STAGES: Record<string, InProcessStage> = {
  cutout: async (run) => (await import("./cutout/stage.ts")).cutout(run),
  "added-model": async (run) => (await import("./added-model.ts")).addedModel(run),
  "own-step": async (run) => (await import("./own-step.ts")).ownStep(run),
  winner: async (run) => (await import("./winner.ts")).winner(run),
  views: async (run) => (await import("../workers/klein/views.ts")).views(run),
  "hex-mask": async (run) => (await import("./masks/stages.ts")).hexMaskStage(run),
  "badge-mask": async (run) => (await import("./masks/stages.ts")).badgeMaskStage(run),
  "badge-scale": async (run) => (await import("./masks/stages.ts")).badgeScaleStage(run),
};
