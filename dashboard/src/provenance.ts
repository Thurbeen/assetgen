import { briefOf } from "../../core/src/gate-1.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PIPELINE } from "../../core/src/runner/queue.ts";
import { fileIn } from "../../core/src/bulk.ts";
import { carriesStamps, readStamp, type Stamp } from "../../core/src/stamp.ts";
import { readJson } from "./monitor.ts";

export type Provenance = {
  asset: string;
  stage: string;
  round: string;
  prompt: string | null;
  model: string | null;
  revision: string | null;
  seed: number | null;
  steps: number | null;
  guidance: number | null;
  width: number | null;
  height: number | null;
  references: string[];
  adapters: { name: string; sha256: string }[];
  rules: string[];
  stamp: Stamp | null;
  stampMissing: boolean;
  rerun: boolean;
};

type Recorded = Omit<Provenance, "asset" | "stamp" | "stampMissing" | "rerun">;

type Fields = Record<string, unknown>;
type Draw = { output?: unknown; prompt?: unknown; references?: unknown; seed?: unknown };
type StageRecord = Fields & {
  files?: Fields;
  outputs?: Fields;
  inputs?: Fields;
  params?: Fields;
  metrics?: Fields;
  provenance?: Fields;
};
type Manifest = { rounds?: Record<string, { stages?: Record<string, StageRecord> }> };

const ADAPTER_INPUT = /^adapter\/(.+)\.safetensors$/;
const SAFE_ASSET = /^\w[\w.-]*$/;

const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
const text = (...values: unknown[]) => values.find((v): v is string => typeof v === "string" && v !== "") ?? null;
const number = (...values: unknown[]) => values.find((v): v is number => typeof v === "number") ?? null;
const texts = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

function promptOf(record: StageRecord, file: string, draw: Draw | undefined): string | null {
  const metrics = fields(record.metrics);
  const byFile = fields(metrics.prompts)[file];
  const sides = texts(metrics.sides);
  const listed = Array.isArray(metrics.prompts) ? texts(metrics.prompts) : [];
  const bySide =
    listed.length === sides.length ? listed[sides.findIndex((side) => file === `concept_${side}.png`)] : undefined;
  const single = (prompt: unknown) => (Array.isArray(prompt) && prompt.length === 1 ? prompt[0] : prompt);
  return text(draw?.prompt, byFile, bySide, single(metrics.prompt), single(record.prompt));
}

function knownBrief(store: string, drawn: Parameters<typeof briefOf>[1]): ReturnType<typeof briefOf> {
  try {
    return briefOf(store, drawn);
  } catch {
    return undefined;
  }
}

function provenanceIn(
  stage: string,
  round: string,
  record: StageRecord,
  file: string,
  briefDrawnFrom: () => ReturnType<typeof briefOf>,
): Recorded {
  const params = fields(record.params);
  const metrics = fields(record.metrics);
  const recorded = fields(record.provenance);
  const draws = Array.isArray(params.draws) ? (params.draws as Draw[]) : [];
  const draw = draws.find((d) => d.output === file);
  const brief = draw ? briefDrawnFrom() : undefined;
  const inputs = Object.entries(fields(record.inputs));
  return {
    stage,
    round,
    prompt: promptOf(record, file, draw),
    model: text(metrics.model, params.model, record.model),
    revision: text(recorded.model_revision, metrics.revision, record.model_revision),
    seed: number(draw?.seed, params.seed, recorded.seed, record.seed),
    steps: number(params.steps, params.num_inference_steps),
    guidance: number(params.guidance, params.guidance_scale),
    width: number(params.width),
    height: number(params.height),
    references: draw
      ? texts(draw.references)
      : inputs.map(([name]) => name).filter((name) => !ADAPTER_INPUT.test(name)),
    adapters: inputs.flatMap(([name, sha]) => {
      const adapter = ADAPTER_INPUT.exec(name)?.[1];
      return adapter && typeof sha === "string" ? [{ name: adapter, sha256: sha }] : [];
    }),
    rules: [
      ...(text(params.profile) ? [`profile ${params.profile}`] : []),
      ...(brief?.direction ? [`direction ${brief.direction} in force when queued`] : []),
      ...(brief?.entries?.length ? [`ideas ${brief.entries.join(", ")}`] : []),
      ...(brief?.subject ? [`subject ${brief.subject}`] : []),
      ...(brief?.pose ? [`pose ${brief.pose}`] : []),
      ...(text(params.style) ? [`style ${params.style}`] : []),
    ],
  };
}

const UNRECORDED: Omit<Recorded, "stage" | "round"> = {
  prompt: null,
  model: null,
  revision: null,
  seed: null,
  steps: null,
  guidance: null,
  width: null,
  height: null,
  references: [],
  adapters: [],
  rules: [],
};

function recordedIn(store: string, asset: string, file: string): Recorded | undefined {
  const manifest = readJson<Manifest>(join(store, asset, "manifest.json"), {});
  for (const [round, entry] of Object.entries(manifest.rounds ?? {}))
    for (const [stage, record] of Object.entries(entry.stages ?? {}))
      if (Object.hasOwn(fields(record.files ?? record.outputs), file))
        return provenanceIn(stage, round, record, file.split("/").at(-1) as string, () =>
          knownBrief(store, { asset, stage, round }),
        );
  return undefined;
}

export function provenanceOf(store: string, path: string): Provenance | undefined {
  const [asset, ...rest] = path.split("/");
  const file = rest.join("/");
  if (!asset || !SAFE_ASSET.test(asset) || !file || rest.includes("..")) return undefined;
  const stamp = readStamp(fileIn(store, path)) ?? null;
  const recorded = recordedIn(store, asset, file);
  const stampMissing = stamp === null && carriesStamps(file) && existsSync(fileIn(store, path));
  const rerun = existsSync(join(store, PIPELINE, "store.json"));
  if (recorded) return { asset, ...recorded, stamp, stampMissing, rerun };
  if (stamp) return { asset, stage: stamp.stage, round: stamp.round, ...UNRECORDED, stamp, stampMissing, rerun };
  return undefined;
}
