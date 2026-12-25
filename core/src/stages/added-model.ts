import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { NAME } from "../compat.ts";
import type { JobResult } from "../documents.ts";
import { JobFailure, type JobRun } from "../runner/transport.ts";

const isAPicture = (name: string) => name.startsWith("picture.");

export async function addedModel({ dir, job }: JobRun): Promise<JobResult> {
  if (Array.isArray(job.params.redo_comments))
    throw new JobFailure(
      `the model of ${job.asset} was made outside ${NAME}, so no stage can make it again: add the changed file with ${NAME} asset add-model`,
    );
  const kept = Object.entries(job.inputs).filter(([name]) => !isAPicture(name));
  for (const [name, { path }] of kept) copyFileSync(join(dir, path), join(dir, job.output_dir, name));
  return {
    version: 2,
    job_key: job.job_key,
    status: "ok",
    outputs: Object.fromEntries(kept.map(([name, { sha256 }]) => [name, sha256])),
    metrics: {},
    model_revision: null,
    tool_versions: {},
  };
}
