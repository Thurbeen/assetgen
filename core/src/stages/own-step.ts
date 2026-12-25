import { mkdirSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { JobResult } from "../documents.ts";
import { canBeAnInput, commandOf, settingsOf } from "../own-step.ts";
import { type JobRun, logTail, spawnAndWait } from "../runner/transport.ts";
import { sha256OfFile } from "../verify.ts";

const FINISHED = "exit code 0";
const INPUTS = "inputs";

const leftIn = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => ({ file: relative(folder, join(entry.parentPath, entry.name)), isFile: entry.isFile() }));

export async function ownStep(run: JobRun): Promise<JobResult> {
  const { dir, job } = run;
  const places = { in: join(dir, INPUTS), out: join(dir, job.output_dir) };
  mkdirSync(places.in, { recursive: true });
  const answer = {
    version: 2 as const,
    job_key: job.job_key,
    metrics: {},
    model_revision: null,
    tool_versions: {},
  };
  const failed = (error: string): JobResult => ({ ...answer, status: "failed", outputs: {}, error });

  const argv = commandOf(job.params, places);
  const ending = await spawnAndWait(argv, run, settingsOf(job.params));
  if (ending !== FINISHED) return failed(`${argv[0]} ended with ${ending}: ${logTail(dir)}`);
  const left = leftIn(places.out);
  if (left.length === 0) return failed("the command left no file in {out}");
  const unusable = left.find(({ file, isFile }) => !isFile || !canBeAnInput(file));
  if (unusable)
    return failed(
      `the command left ${unusable.file} in {out}: a result is a plain file named with letters, digits, ".", "_" and "-"`,
    );
  const outputs: Record<string, string> = {};
  for (const { file } of left) outputs[file] = await sha256OfFile(join(places.out, file));
  return { ...answer, status: "ok", outputs };
}
