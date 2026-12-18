#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Type from "typebox";
import { parse } from "../../contract.ts";
import { type Check, type Job, type JobResult, parseJob } from "../../documents.ts";
import { ACCEPTED_BY_MANIFOLD } from "../../mesh/manifold.ts";
import { checkMesh, DEFAULT_DEGENERATE_RATIO } from "../../mesh/mesh.ts";
import { loadModel } from "../../mesh/model.ts";
import { checkQuads, type PolygonMesh, parseObj, weldedToObj, writePolygonGlb } from "../../mesh/polygons.ts";
import { countEdges, weld } from "../../mesh/topology.ts";
import { verdict } from "../../mesh/verdict.ts";
import { RESULT_FILE } from "../../runner/transport.ts";

const USAGE = `usage: stage.ts CLI... JOB

Runs the retopo stage for a job: it hands the job's one closed .glb input to a QuadWild-BiMDF CLI
and checks the quad mesh it answers.
  CLI  the command that retopologises a folder, called as CLI FOLDER SCALE: it reads FOLDER/dense.obj and
       writes FOLDER/quads.obj, with quads SCALE times as long as at scale 1. The stage runs it once more,
       with a larger scale, when the first quads are over the triangle budget.
  JOB  the path of job.json; result.json is written beside it`;

const Params = Type.Object(
  {
    triangles: Type.Integer({ minimum: 1, description: "the profile's triangle budget for the game mesh" }),
    min_quad_fraction: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
    timeout_seconds: Type.Optional(Type.Integer({ minimum: 1 })),
    redo_comments: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

const DEFAULT_MIN_QUAD_FRACTION = 0.9;
const ERROR_TAIL_CHARACTERS = 500;
const DENSE_FILE = "dense.obj";
const QUADS_FILE = "quads.obj";
const MODEL_FILE = "model.glb";
const MANIFOLD_ACCEPTED = 1;
const FIRST_SCALE = 1;
const SCALE_MARGIN = 1.1;
const DEFAULT_TIMEOUT_SECONDS = 3600;
const OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Answer = Pick<JobResult, "status" | "outputs" | "metrics"> & Partial<Pick<JobResult, "checks" | "error">>;

function denseInput(job: Job, dir: string): string {
  const glbs = Object.entries(job.inputs).filter(([name]) => name.toLowerCase().endsWith(".glb"));
  if (glbs.length !== 1)
    throw new Error(
      `the retopo stage takes one .glb input, and was given ${glbs.length}: ${Object.keys(job.inputs).join(", ")}`,
    );
  return join(dir, (glbs[0] as [string, { path: string }])[1].path);
}

function openInput(boundaryEdges: number, nonManifoldEdges: number): Check {
  const open = boundaryEdges + nonManifoldEdges;
  return {
    ...verdict("maxOpenInputEdges", "max", "boundary and non-manifold edges of the input mesh", open, 0),
    message: `the input mesh has ${boundaryEdges} boundary edges and ${nonManifoldEdges} non-manifold edges: QuadWild retopologises a closed manifold mesh only`,
  };
}

type Cli = { argv: string[]; timeoutSeconds: number };

function runFailure(command: string, error: NodeJS.ErrnoException, timeoutSeconds: number): Error {
  if (error.code === "ETIMEDOUT")
    return new Error(`${command} did not finish within ${timeoutSeconds} s and was stopped`);
  if (error.code === "ENOBUFS")
    return new Error(`${command} printed more than ${OUTPUT_LIMIT_BYTES} bytes and was stopped`);
  return new Error(`cannot start ${command}: ${error.message}`);
}

function runCli({ argv, timeoutSeconds }: Cli, folder: string, scale: number): PolygonMesh {
  const [command = "", ...rest] = argv;
  const run = spawnSync(command, [...rest, folder, String(scale)], {
    encoding: "utf8",
    maxBuffer: OUTPUT_LIMIT_BYTES,
    timeout: timeoutSeconds * 1000,
  });
  process.stdout.write(run.stdout ?? "");
  process.stderr.write(run.stderr ?? "");
  if (run.error) throw runFailure(command, run.error, timeoutSeconds);
  if (run.status !== 0)
    throw new Error(
      `${command} ended with exit code ${run.status}: ${`${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim().slice(-ERROR_TAIL_CHARACTERS)}`,
    );
  return parseObj(readFileSync(join(folder, QUADS_FILE), "utf8"), QUADS_FILE);
}

const trianglesOf = (mesh: PolygonMesh) => mesh.faces.reduce((sum, face) => sum + face.length - 2, 0);

function quadsWithinBudget(cli: Cli, folder: string, budget: number): { quads: PolygonMesh; scale: number } {
  const first = runCli(cli, folder, FIRST_SCALE);
  if (trianglesOf(first) <= budget) return { quads: first, scale: FIRST_SCALE };
  const scale = FIRST_SCALE * Math.sqrt(trianglesOf(first) / budget) * SCALE_MARGIN;
  return { quads: runCli(cli, folder, scale), scale };
}

async function retopologise(cli: string[], job: Job, dir: string): Promise<Answer> {
  const params = parse(Params, job.params, "the retopo params");
  const welded = weld(await loadModel(denseInput(job, dir)), 0);
  const dense = countEdges(welded, DEFAULT_DEGENERATE_RATIO);
  const input = { input_triangles: welded.triangles.length / 3, input_boundary_edges: dense.boundaryEdges };
  const out = join(dir, job.output_dir);
  mkdirSync(out, { recursive: true });
  if (dense.boundaryEdges + dense.nonManifoldEdges > 0) {
    const bytes = weldedToObj(welded);
    writeFileSync(join(out, DENSE_FILE), bytes);
    return {
      status: "ok",
      outputs: { [DENSE_FILE]: sha256(Buffer.from(bytes)) },
      metrics: input,
      checks: [openInput(dense.boundaryEdges, dense.nonManifoldEdges)],
    };
  }

  const folder = join(dir, "quadwild");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, DENSE_FILE), weldedToObj(welded));
  const started = performance.now();
  const timeoutSeconds = params.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
  const { quads, scale } = quadsWithinBudget({ argv: cli, timeoutSeconds }, folder, params.triangles);
  copyFileSync(join(folder, QUADS_FILE), join(out, QUADS_FILE));
  await writePolygonGlb(quads, join(out, MODEL_FILE));
  const mesh = await checkMesh(join(out, MODEL_FILE), {
    maxNonManifoldEdges: 0,
    maxBoundaryEdges: 0,
    maxInconsistentEdges: 0,
    maxDegenerateTriangles: 0,
    maxTriangles: params.triangles,
  });
  const quadCheck = checkQuads(quads, { minQuadFraction: params.min_quad_fraction ?? DEFAULT_MIN_QUAD_FRACTION });
  const manifold = verdict(
    "manifold3d",
    "min",
    "manifold-3d's acceptance of the mesh, 1 when it accepts it,",
    mesh.metrics.manifold3d.status === ACCEPTED_BY_MANIFOLD ? MANIFOLD_ACCEPTED : 0,
    MANIFOLD_ACCEPTED,
  );
  return {
    status: "ok",
    outputs: Object.fromEntries(
      [QUADS_FILE, MODEL_FILE].map((file) => [file, sha256(readFileSync(join(out, file)))] as const),
    ),
    metrics: {
      ...input,
      seconds: Math.round(performance.now() - started) / 1000,
      scale,
      faces: quadCheck.metrics.faces,
      quads: quadCheck.metrics.quads,
      quad_fraction: quadCheck.metrics.quadFraction,
      triangles: mesh.metrics.triangles,
      manifold3d: mesh.metrics.manifold3d.status,
    },
    checks: [...mesh.verdicts, ...quadCheck.verdicts, manifold],
  };
}

const args = process.argv.slice(2);
const jobPath = args.at(-1);
const cli = args.slice(0, -1);
if (!jobPath || cli.length === 0) {
  console.error(USAGE);
  process.exit(2);
}

const dir = dirname(jobPath);
const job = parseJob(JSON.parse(readFileSync(jobPath, "utf8")), jobPath);
const answer = await retopologise(cli, job, dir).catch(
  (error: unknown): Answer => ({
    status: "failed",
    outputs: {},
    metrics: {},
    error: error instanceof Error ? error.message : String(error),
  }),
);
const result: JobResult = {
  version: 2,
  job_key: job.job_key,
  model_revision: null,
  tool_versions: { [job.tool.name]: job.tool.version },
  ...answer,
};
writeFileSync(join(dir, `${RESULT_FILE}.tmp`), JSON.stringify(result, null, 1));
renameSync(join(dir, `${RESULT_FILE}.tmp`), join(dir, RESULT_FILE));
