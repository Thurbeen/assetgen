import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { type Findings, parseFindings } from "../documents.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { PIPELINE } from "../runner/queue.ts";
import { readJson } from "../store.ts";
import { billedSeconds, costOf, readInstances, rentalsDir } from "./ledger.ts";
import { type GpuSample, RentalBatch, type RentalInstance, type Split } from "./schema.ts";

const FULL_UTILISATION = 100;

export type Sampled = RentalInstance["sampled"];

export function sampledSeconds(samples: GpuSample[]): Sampled {
  const sampled: Sampled = { model_load: 0, compute: 0, waiting: 0 };
  for (const { seconds, util, phase } of samples) {
    const busy = (seconds * util) / FULL_UTILISATION;
    if (phase === "load") sampled.model_load += seconds;
    else if (phase === "io") sampled.waiting += seconds;
    else {
      sampled.compute += busy;
      sampled.waiting += seconds - busy;
    }
  }
  return sampled;
}

function splitOf(billed: number, startup: number, sampled: Sampled): Split {
  return {
    startup,
    ...sampled,
    idle: Math.max(0, billed - startup - sampled.model_load - sampled.compute - sampled.waiting),
  };
}

export const splitBilledSeconds = ({
  billedSeconds: billed,
  startupSeconds,
  samples,
}: {
  billedSeconds: number;
  startupSeconds: number;
  samples: GpuSample[];
}): Split => splitOf(billed, startupSeconds, sampledSeconds(samples));

type Used = Pick<RentalInstance, "created_at" | "running_at" | "deleted_at" | "sampled"> & {
  stop_at?: string | undefined;
};

export function splitOfInstance(record: Used, now: number): Split {
  const billed = billedSeconds(record, now);
  const startup =
    record.running_at === null
      ? billed
      : Math.min(billed, (Date.parse(record.running_at) - Date.parse(record.created_at)) / 1000);
  return splitOf(billed, startup, record.sampled);
}

export const computeShare = ({ compute }: Split, billed: number): number | null =>
  billed > 0 ? Math.min(1, compute / billed) : null;

const batchPath = (store: string, batch: string) => join(rentalsDir(store), "batches", `${batch}.json`);

export function writeBatchRecord(store: string, batch: string, now: number): RentalBatch {
  const instances = readInstances(store).filter((record) => record.batch === batch);
  const split: Split = { startup: 0, model_load: 0, compute: 0, waiting: 0, idle: 0 };
  for (const record of instances)
    for (const [part, seconds] of Object.entries(splitOfInstance(record, now))) split[part as keyof Split] += seconds;
  const billed = instances.reduce((sum, record) => sum + billedSeconds(record, now), 0);
  const record: RentalBatch = {
    version: 2,
    batch,
    instances: instances.map((instance) => instance.name),
    jobs: instances.reduce((sum, instance) => sum + instance.jobs, 0),
    billed_seconds: billed,
    cost: instances.reduce((sum, instance) => sum + costOf(instance, now), 0),
    split,
    sending_seconds: instances.reduce((sum, { transfers }) => sum + (transfers?.seconds ?? 0), 0),
    compute_share: computeShare(split, billed),
  };
  writeJsonAtomic(batchPath(store, batch), parse(RentalBatch, record, batchPath(store, batch)));
  return record;
}

const findingsPath = (store: string) => join(store, PIPELINE, "findings.json");

const percent = (share: number) => `${Number((share * 100).toFixed(2))}%`;

export function openFindingWhenUnder(
  store: string,
  record: RentalBatch,
  minComputeShare: number | undefined,
  about: { round: string; stages: string[] },
) {
  if (minComputeShare === undefined || record.compute_share === null || record.compute_share >= minComputeShare) return;
  const path = findingsPath(store);
  const document: Findings = existsSync(path) ? parseFindings(readJson(path), path) : { version: 2, findings: [] };
  const id = `rental-compute-share-${record.batch}`;
  const seconds = Object.entries(record.split).map(
    ([part, value]) => `${part.replace("_", " ")} ${value.toFixed(1)} s`,
  );
  const known = document.findings.find((finding) => finding.id === id);
  const finding: Findings["findings"][number] = {
    id,
    batch: record.batch,
    round: about.round,
    stage: about.stages.join(","),
    source: "runner",
    severity: "major",
    status: known?.status ?? "open",
    what: `batch ${record.batch} computed for ${percent(record.compute_share)} of its ${record.billed_seconds.toFixed(1)} billed rented seconds, under rentals.minComputeShare ${percent(minComputeShare)}: ${seconds.join(", ")}`,
    at: new Date().toISOString(),
  };
  writeJsonAtomic(
    path,
    parseFindings({ ...document, findings: [...document.findings.filter((other) => other.id !== id), finding] }, path),
  );
}
