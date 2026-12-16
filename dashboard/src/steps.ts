import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { ContractError } from "../../core/src/contract.ts";
import { recordReview } from "../../core/src/runner/reviews.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import { rentalsReport } from "../../core/src/rentals-report.ts";
import { type StepFile, stepsReport } from "../../core/src/steps.ts";
import type { Config } from "./config.ts";
import { Refused } from "./review.ts";

const FILE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".json": "application/json",
};
const DECISIONS = ["approved", "redo", "qa-passed"] as const;

const withUrl = (config: Config) => (file: StepFile) => ({
  ...file,
  url: file.path ? `/p/${config.id}/file/${file.path.split("/").map(encodeURIComponent).join("/")}` : "",
});

export function steps(config: Config) {
  const report = stepsReport(config.store);
  const url = withUrl(config);
  return {
    ...report,
    assets: report.assets.map((asset) => ({
      ...asset,
      runs: asset.runs.map((run) => ({
        ...run,
        steps: run.steps.map((step) => ({ ...step, inputs: step.inputs.map(url), outputs: step.outputs.map(url) })),
      })),
    })),
  };
}

export function forgottenRentals(config: Config): number {
  try {
    return rentalsReport(config.store).instances.filter((instance) => instance.forgotten).length;
  } catch {
    return 0;
  }
}

export function storeFile(config: Config, relativePath: string): { path: string; type: string } | undefined {
  const type = FILE_TYPES[extname(relativePath).toLowerCase()];
  if (!type || relativePath.split("/").some((part) => part.startsWith("_") || part.startsWith("."))) return undefined;
  if (!existsSync(config.store)) return undefined;
  const root = realpathSync(config.store);
  const path = resolve(root, relativePath);
  if (!path.startsWith(root + sep) || !existsSync(path) || !statSync(path).isFile()) return undefined;
  return realpathSync(path).startsWith(root + sep) ? { path, type } : undefined;
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new Refused(400, `${field} must be text`);
  return value;
};

export async function stageReview(config: Config, body: unknown) {
  if (typeof body !== "object" || body === null) throw new Refused(400, "send a JSON object");
  const request = body as Record<string, unknown>;
  const decision = DECISIONS.find((known) => known === request.decision);
  if (!decision) throw new Refused(400, `decision must be one of ${DECISIONS.join(", ")}`);
  try {
    return recordReview(config.store, {
      asset: text(request.asset, "asset"),
      round: text(request.round, "round"),
      stage: text(request.stage, "stage"),
      decision,
      comment: typeof request.comment === "string" ? request.comment : "",
      by: "owner",
    });
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}
