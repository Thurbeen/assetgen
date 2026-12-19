import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../../contract.ts";
import type { Check, Job, JobResult } from "../../documents.ts";
import { decodeRgb } from "../../image/pixels.ts";
import { own } from "../../runner/files.ts";
import { JobFailure, type JobRun, resultOverHttp, sendTogether } from "../../runner/transport.ts";
import { facesOpposite } from "./facing.ts";
import { type Draw, type KleinParams, ViewsParams } from "./schema.ts";

const REDRAW_POLL_MS = 250;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Redrawer = (draw: Draw, seed: number) => Promise<JobResult>;

function redrawerOf(run: JobRun, params: ViewsParams): Redrawer {
  const transport = own(run.workers, params.redraw_worker)?.transport;
  if (transport?.kind !== "http")
    throw new JobFailure(
      `the views stage redraws through the worker ${params.redraw_worker}, which the batch does not define as an http worker`,
    );
  if (!run.holdsGpu)
    throw new JobFailure(
      "the views stage redraws on the GPU and the runner holds no GPU lock for it: give its worker a variant that needs VRAM",
    );
  const tool = own(run.workers, params.redraw_worker)?.tool ?? run.job.tool;
  return async (draw, seed) => {
    const redraw: KleinParams = {
      ...(params.variant === undefined ? {} : { variant: params.variant }),
      ...(params.model === undefined ? {} : { model: params.model }),
      seed,
      width: params.width,
      height: params.height,
      steps: params.steps,
      draws: [draw],
    };
    const job: Job = { ...run.job, tool, params: redraw };
    await sendTogether(transport.url, [job]);
    const result = await resultOverHttp(transport.url, transport.poll_ms ?? REDRAW_POLL_MS, job);
    if (result.status === "failed")
      throw new JobFailure(`the redraw of ${draw.output} failed: ${result.error ?? "the worker gave no error"}`);
    return result;
  };
}

export async function views(run: JobRun): Promise<JobResult> {
  const params = parse(ViewsParams, run.job.params, "the views params");
  const out = join(run.dir, run.job.output_dir);
  const bytesOf = new Map<string, Uint8Array>();
  for (const { output } of params.draws) {
    const drawn = own(run.job.inputs, `${params.drawn}/${output}`);
    if (!drawn) throw new JobFailure(`the stage ${params.drawn} gave no ${output}`);
    bytesOf.set(output, readFileSync(join(run.dir, drawn.path)));
    writeFileSync(join(out, output), bytesOf.get(output) as Uint8Array);
  }
  const pictureOf = (output: string) => decodeRgb(bytesOf.get(output) as Uint8Array, output);

  const checks: Check[] = [];
  const metrics: Record<string, unknown> = {};
  let redrawn: JobResult | undefined;
  const [kept, turned] = params.opposite ?? [];
  const turnedDraw = params.draws.find((draw) => draw.output === turned);
  if (kept !== undefined && turned !== undefined && bytesOf.has(kept) && turnedDraw) {
    const redraw = redrawerOf(run, params);
    const opposite = () => facesOpposite(pictureOf(kept), pictureOf(turned));
    let redraws = 0;
    while (!opposite() && redraws < params.facing_redraws) {
      redraws += 1;
      redrawn = await redraw(turnedDraw, params.seed + redraws);
      bytesOf.set(turned, readFileSync(join(out, turned)));
    }
    const passed = opposite();
    const after = `after ${redraws} ${redraws === 1 ? "redraw" : "redraws"}`;
    metrics.right_redraws = redraws;
    metrics.sides_face_opposite = passed;
    checks.push({
      name: `${kept} and ${turned} face opposite ways within ${params.facing_redraws} redraws`,
      passed,
      value: redraws,
      limit: params.facing_redraws,
      message: passed
        ? `${kept} and ${turned} face opposite ways ${after}`
        : `${kept} and ${turned} face the same way ${after}`,
    });
  }
  return {
    version: 2,
    job_key: run.job.job_key,
    status: "ok",
    outputs: Object.fromEntries([...bytesOf].map(([output, bytes]) => [output, sha256(bytes)])),
    metrics,
    checks,
    model_revision: redrawn?.model_revision ?? null,
    tool_versions: redrawn?.tool_versions ?? {},
  };
}
