#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type JobResult, parseJob } from "../../documents.ts";
import { RESULT_FILE } from "../transport.ts";

const USAGE = `usage: python-stage.ts PYTHON JOB

Runs one stage of the Python pipeline (python -m thurcast.stages.<stage>) for a job, unchanged.
  PYTHON  the interpreter of the environment that holds the thurcast package
  JOB     the path of job.json; result.json is written beside it

Job params: profile (default generic), prompt, project and kind (a project config's path and the asset's
kind: its rules then build the prompts), and any param of the stage, such as triangles.`;

const NOT_STAGE_PARAMS = new Set(["profile", "prompt", "project", "kind", "variant", "redo_comments"]);
const ASSET_FILE = "asset.json";
const ERROR_TAIL_CHARACTERS = 500;

type PythonStageRecord = {
  status?: string;
  metrics?: Record<string, unknown>;
  params?: Record<string, unknown>;
  seconds?: number;
};

const [python, jobPath] = process.argv.slice(2);
if (!python || !jobPath) {
  console.error(USAGE);
  process.exit(2);
}

const dir = dirname(jobPath);
const job = parseJob(JSON.parse(readFileSync(jobPath, "utf8")), jobPath);
const folder = join(dir, "asset");
mkdirSync(folder, { recursive: true });

const given = new Set([ASSET_FILE]);
for (const [name, input] of Object.entries(job.inputs)) {
  copyFileSync(join(dir, input.path), join(folder, basename(name)));
  given.add(basename(name));
}

const text = (value: unknown, otherwise: string) => (typeof value === "string" ? value : otherwise);
const stageParams = Object.fromEntries(Object.entries(job.params).filter(([name]) => !NOT_STAGE_PARAMS.has(name)));
const producers = Object.fromEntries(
  Object.keys(job.inputs).map((name) => [name.split("/")[0] ?? "", { status: "done" }]),
);
const asset = {
  name: job.asset,
  prompt: text(job.params.prompt, ""),
  profile: text(job.params.profile, "generic"),
  ...(typeof job.params.project === "string" ? { project: job.params.project, kind: text(job.params.kind, "") } : {}),
  params: { [job.stage]: stageParams },
  stages: producers,
};
writeFileSync(join(folder, ASSET_FILE), JSON.stringify(asset, null, 2));

const run = spawnSync(python, ["-m", `thurcast.stages.${job.stage}`, folder], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  maxBuffer: 64 * 1024 * 1024,
});
process.stdout.write(run.stdout ?? "");
process.stderr.write(run.stderr ?? "");

const recorded =
  (JSON.parse(readFileSync(join(folder, ASSET_FILE), "utf8")) as { stages: Record<string, PythonStageRecord> }).stages[
    job.stage
  ] ?? {};
const lastWords = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim().split("\n").at(-1) ?? "";
const failure = run.error
  ? `cannot start ${python}: ${run.error.message}`
  : run.status !== 0
    ? `python -m thurcast.stages.${job.stage} ended with exit code ${run.status}: ${lastWords.slice(-ERROR_TAIL_CHARACTERS)}`
    : recorded.status !== "done"
      ? `the stage recorded the status ${recorded.status ?? "(none)"}: ${text(recorded.metrics?.error, lastWords)}`
      : undefined;

const outputs: Record<string, string> = {};
if (!failure) {
  mkdirSync(join(dir, job.output_dir), { recursive: true });
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isFile() || given.has(entry.name)) continue;
    copyFileSync(join(folder, entry.name), join(dir, job.output_dir, entry.name));
    outputs[entry.name] = createHash("sha256")
      .update(readFileSync(join(folder, entry.name)))
      .digest("hex");
  }
}

const { model, revision } = recorded.metrics ?? {};
const NO_MODEL = "none";
const reportedModel = typeof model === "string" && model !== NO_MODEL ? model : null;
const result: JobResult = {
  version: 2,
  job_key: job.job_key,
  status: failure ? "failed" : "ok",
  outputs,
  metrics: failure ? {} : { ...recorded.metrics, seconds: recorded.seconds ?? null, params: recorded.params ?? {} },
  model_revision: reportedModel && typeof revision === "string" ? `${reportedModel}@${revision}` : reportedModel,
  tool_versions: {
    [job.tool.name]: job.tool.version,
    python: spawnSync(python, ["--version"], { encoding: "utf8" }).stdout?.trim().replace("Python ", "") || "unknown",
  },
  ...(failure ? { error: failure } : {}),
};
writeFileSync(join(dir, `${RESULT_FILE}.tmp`), JSON.stringify(result, null, 1));
renameSync(join(dir, `${RESULT_FILE}.tmp`), join(dir, RESULT_FILE));
