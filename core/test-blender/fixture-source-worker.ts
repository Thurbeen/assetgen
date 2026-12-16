import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const jobPath = process.argv[2];
if (!jobPath) throw new Error("usage: fixture-source-worker.ts JOB");
const dir = dirname(jobPath);
const job = JSON.parse(readFileSync(jobPath, "utf8")) as {
  job_key: string;
  output_dir: string;
  params: { files: Record<string, string> };
};
const outputs: Record<string, string> = {};
for (const [name, source] of Object.entries(job.params.files)) {
  const bytes = readFileSync(source);
  mkdirSync(dirname(join(dir, job.output_dir, name)), { recursive: true });
  writeFileSync(join(dir, job.output_dir, name), bytes);
  outputs[name] = createHash("sha256").update(bytes).digest("hex");
}
writeFileSync(
  join(dir, "result.json.tmp"),
  JSON.stringify({
    version: 2,
    job_key: job.job_key,
    status: "ok",
    outputs,
    metrics: {},
    model_revision: null,
    tool_versions: {},
  }),
);
renameSync(join(dir, "result.json.tmp"), join(dir, "result.json"));
