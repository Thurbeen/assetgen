import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const jobPath = process.argv.at(-1);
if (!jobPath) throw new Error("usage: fake-blender-bake.ts JOB");
const job = JSON.parse(readFileSync(jobPath, "utf8")) as { job_key: string; params: { low: string } };
writeFileSync(
  join(dirname(jobPath), "result.json.tmp"),
  JSON.stringify({
    version: 2,
    job_key: job.job_key,
    status: "failed",
    outputs: {},
    metrics: {},
    model_revision: null,
    tool_versions: {},
    error: `the low model ${job.params.low} has no UV set on orb: unwrap it first (the uvs stage) so the bake has UVs to land on`,
  }),
);
renameSync(join(dirname(jobPath), "result.json.tmp"), join(dirname(jobPath), "result.json"));
