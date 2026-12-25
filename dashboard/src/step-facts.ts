import { NAME } from "../../core/src/compat.ts";
import type { Step } from "../../core/src/steps.ts";

type Run = NonNullable<Step["run"]>;
export type StepFacts = Pick<Step, "stage" | "run" | "model_revision" | "licence" | "metrics">;

const NOT_RECORDED = "not recorded";
export const PRODUCT = `${NAME.charAt(0).toUpperCase()}${NAME.slice(1)}`;

const orNotRecorded = (what: string, value: string | undefined) => value ?? `${what} ${NOT_RECORDED}`;

const madeOutside = ({ with: tool, licence }: NonNullable<Run["origin"]>) =>
  `made outside ${PRODUCT}, ${tool ? `with ${tool}` : `what made it ${NOT_RECORDED}`} (${orNotRecorded("licence", licence)})`;

function modelText({ run, model_revision, licence }: StepFacts): string {
  const { name, repository, revision, licence: known = licence } = run?.model ?? {};
  const reported = [repository, revision].filter(Boolean).join("@") || name || model_revision;
  return reported ? `${reported} (${orNotRecorded("licence", known)})` : `model ${NOT_RECORDED}`;
}

function gpuText({ cpu, gpu }: NonNullable<Run["where"]>): string {
  if (cpu) return "CPU";
  if (!gpu) return `GPU ${NOT_RECORDED}`;
  const memory = gpu.memory_mib === undefined ? undefined : `${gpu.memory_mib} MiB`;
  const count = gpu.count !== undefined && gpu.count > 1 ? `${gpu.count} x ` : "";
  return `${count}${orNotRecorded("GPU", gpu.name)}, ${orNotRecorded("memory", memory)}`;
}

function placeText(where: Run["where"]): string {
  if (!where?.place) return `place ${NOT_RECORDED}`;
  const place = where.place === "rented" ? `rented ${orNotRecorded("machine", where.machine)}` : "this computer";
  return `${place} (${gpuText(where)})`;
}

const costText = (usd: number | undefined) => (usd === undefined ? `cost ${NOT_RECORDED}` : `$${usd.toFixed(4)}`);

function secondsText({ run, metrics }: StepFacts): string {
  if (run?.seconds !== undefined) return `${run.seconds.toFixed(1)} s`;
  const worked = run ? undefined : metrics?.seconds;
  return typeof worked === "number" ? `${worked.toFixed(1)} s by its worker` : `time ${NOT_RECORDED}`;
}

export function factsLine(step: StepFacts): string {
  const facts = step.run?.origin
    ? [madeOutside(step.run.origin)]
    : [modelText(step), placeText(step.run?.where), secondsText(step), costText(step.run?.cost?.usd)];
  return `    ${step.stage}: ${facts.join(" · ")}`;
}
