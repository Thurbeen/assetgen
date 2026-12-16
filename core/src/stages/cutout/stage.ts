import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { InferenceSession, Tensor } from "onnxruntime-node";
import Type from "typebox";
import { parse } from "../../contract.ts";
import type { Check, JobResult } from "../../documents.ts";
import { JobFailure, type JobRun } from "../../runner/transport.ts";
import { judgeMatte, measureMatte, Thresholds } from "./checks.ts";
import { decodeRgb, encodeCutout, encodeMatte, matteOf, modelInput } from "./matte.ts";
import { BIREFNET, BIREFNET_HALF_PRECISION, cachedModel, ModelSpec } from "./model.ts";

const Params = Type.Object(
  {
    variant: Type.Optional(Type.String()),
    model: Type.Optional(ModelSpec),
    checks: Type.Optional(Thresholds),
    redo_comments: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

const PNG = /\.png$/i;
const ERRORS_ONLY = 3;
const PINNED: Record<string, string> = (
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  }
).dependencies;
const TOOLS = ["onnxruntime-node", "fast-png"];

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const millisecondsSince = (start: number) => Math.round(performance.now() - start);

type Picture = { name: string; stem: string; path: string };

function picturesOf(run: JobRun): Picture[] {
  const pictures = Object.entries(run.job.inputs)
    .filter(([name]) => PNG.test(name))
    .map(([name, input]) => ({
      name: basename(name),
      stem: basename(name).replace(PNG, ""),
      path: join(run.dir, input.path),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (pictures.length === 0) throw new JobFailure("the cutout stage was given no PNG input");
  const twice = pictures.find((picture, index) => pictures.findIndex((other) => other.stem === picture.stem) !== index);
  if (twice) throw new JobFailure(`two inputs are named ${twice.name}: their cut-outs would have the same name`);
  return pictures;
}

async function sessionFor(model: string, provider: "cuda" | "cpu"): Promise<InferenceSession> {
  try {
    return await InferenceSession.create(model, { executionProviders: [provider], logSeverityLevel: ERRORS_ONLY });
  } catch (error) {
    throw new JobFailure(
      `ONNX Runtime cannot load the model on the ${provider} execution provider: ${(error as Error).message}`,
    );
  }
}

async function infer(session: InferenceSession, feeds: Record<string, Tensor>, provider: string) {
  try {
    return await session.run(feeds);
  } catch (error) {
    throw new JobFailure(`ONNX Runtime failed on the ${provider} execution provider: ${(error as Error).message}`);
  }
}

export async function cutout(run: JobRun): Promise<JobResult> {
  const params = parse(Params, run.job.params, "the cutout params");
  const pictures = picturesOf(run);
  const provider = run.holdsGpu ? "cuda" : "cpu";
  const spec = params.model ?? (provider === "cuda" ? BIREFNET_HALF_PRECISION : BIREFNET);
  const model = await cachedModel(spec);
  const loading = performance.now();
  const session = await sessionFor(model, provider);
  const modelLoadMs = millisecondsSince(loading);
  const [inputName, outputName] = [session.inputNames[0], session.outputNames[0]];
  if (inputName === undefined || outputName === undefined)
    throw new JobFailure(`the model ${spec.name} names no input or no output`);

  const outputs: Record<string, string> = {};
  const images: Record<string, object> = {};
  const checks: Check[] = [];
  try {
    for (const picture of pictures) {
      const started = performance.now();
      const image = decodeRgb(readFileSync(picture.path), picture.name);
      const input = new Tensor("float32", modelInput(image, spec.size), [1, 3, spec.size, spec.size]);
      const inferring = performance.now();
      const logits = (await infer(session, { [inputName]: input }, provider))[outputName]?.data;
      const inferenceMs = millisecondsSince(inferring);
      if (!(logits instanceof Float32Array) || logits.length !== spec.size * spec.size)
        throw new JobFailure(
          `the model ${spec.name} did not answer one ${spec.size}x${spec.size} matte of 32-bit floats`,
        );
      if (logits.some(Number.isNaN))
        throw new JobFailure(
          `the model ${spec.name} answered values that are not numbers for ${picture.name} on the ${provider} execution provider`,
        );
      const alpha = matteOf(logits, spec.size, image.width, image.height);
      for (const [file, bytes] of [
        [`${picture.stem}.matte.png`, encodeMatte(alpha, image.width, image.height)],
        [`${picture.stem}.cutout.png`, encodeCutout(image, alpha)],
      ] as const) {
        writeFileSync(join(run.dir, run.job.output_dir, file), bytes);
        outputs[file] = sha256(bytes);
      }
      const measured = measureMatte(alpha, image.width, image.height);
      checks.push(...judgeMatte(picture.name, measured, params.checks ?? {}));
      images[picture.name] = {
        width: image.width,
        height: image.height,
        inference_ms: inferenceMs,
        duration_ms: millisecondsSince(started),
        ...measured,
      };
    }
  } finally {
    await session.release();
  }
  return {
    version: 2,
    job_key: run.job.job_key,
    status: "ok",
    outputs,
    metrics: { execution_provider: provider, model_sha256: spec.sha256, model_load_ms: modelLoadMs, images },
    checks,
    model_revision: `${spec.name}@${spec.revision}`,
    tool_versions: Object.fromEntries(TOOLS.map((tool) => [tool, PINNED[tool] ?? "unknown"])),
  };
}
