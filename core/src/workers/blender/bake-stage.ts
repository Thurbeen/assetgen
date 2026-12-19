#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Check, type Job, type JobResult, parseJob } from "../../documents.ts";
import { paletteOf } from "../../mesh/palette.ts";
import { checkTextures, type TextureThresholds } from "../../mesh/texture.ts";
import { verdict } from "../../mesh/verdict.ts";
import { RESULT_FILE } from "../../runner/transport.ts";

const USAGE = `usage: bake-stage.ts BLENDER-WORKER... JOB

Runs the Blender worker's bake operation on a job, then the texture checks on the baked model it wrote.
  BLENDER-WORKER  the command that runs the Blender worker on a job
  JOB             the path of job.json; result.json is written beside it`;

const BAKED_FILE = "baked.glb";
const ERROR_TAIL_CHARACTERS = 500;
const LEAST_BAKED_SHARE = 0.25;

type BakeChecks = { palette?: string[]; texture_checks?: TextureThresholds };

function failed(job: Job, error: string): JobResult {
  return {
    version: 2,
    job_key: job.job_key,
    status: "failed",
    outputs: {},
    metrics: {},
    model_revision: null,
    tool_versions: {},
    error,
  };
}

function runBlender(worker: string[], jobPath: string, job: Job): JobResult {
  const [command = "", ...rest] = worker;
  const run = spawnSync(command, [...rest, jobPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(run.stdout ?? "");
  process.stderr.write(run.stderr ?? "");
  const resultPath = join(dirname(jobPath), RESULT_FILE);
  if (!existsSync(resultPath))
    return failed(
      job,
      `the Blender worker wrote no result (exit ${run.status}): ${`${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim().slice(-ERROR_TAIL_CHARACTERS)}`,
    );
  const result = JSON.parse(readFileSync(resultPath, "utf8")) as JobResult;
  rmSync(resultPath);
  return result;
}

async function textureChecks(job: Job, dir: string, result: JobResult): Promise<Check[]> {
  const params = job.params as BakeChecks;
  const size = result.metrics.size;
  if (typeof size !== "number") throw new Error("the bake reported no map size");
  const checked = await checkTextures(
    [join(dir, job.output_dir, BAKED_FILE)],
    { minAtlasSize: size, maxAtlasSize: size, maxMaterials: 1, ...params.texture_checks },
    { palette: params.palette ? paletteOf(params.palette) : null },
  );
  const [colour] = checked.metrics.maps;
  const baked = colour ? colour.opaquePixels / (colour.width * colour.height) : null;
  return [
    ...checked.verdicts,
    verdict("minBakedShare", "min", "share of the base colour map the bake reached", baked, LEAST_BAKED_SHARE),
  ];
}

const args = process.argv.slice(2);
const jobPath = args.at(-1);
const worker = args.slice(0, -1);
if (!jobPath || worker.length === 0) {
  console.error(USAGE);
  process.exit(2);
}

const dir = dirname(jobPath);
const job = parseJob(JSON.parse(readFileSync(jobPath, "utf8")), jobPath);
const baked = runBlender(worker, jobPath, job);
const result: JobResult =
  baked.status === "ok"
    ? await textureChecks(job, dir, baked).then(
        (checks) => ({ ...baked, checks: [...(baked.checks ?? []), ...checks] }),
        (error: unknown) => failed(job, `the texture checks broke: ${error instanceof Error ? error.message : error}`),
      )
    : baked;
writeFileSync(join(dir, `${RESULT_FILE}.tmp`), JSON.stringify(result, null, 1));
renameSync(join(dir, `${RESULT_FILE}.tmp`), join(dir, RESULT_FILE));
