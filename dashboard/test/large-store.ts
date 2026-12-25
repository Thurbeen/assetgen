import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Manifest, Review, StageRecord } from "../../core/src/documents.ts";
import { planBatch, type StagePlan } from "../../core/src/runner/plan.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  stage,
  type World,
} from "../../core/test/runner/support.ts";

const LOOKS = ["amber", "brass", "cedar", "dusty", "early", "faded", "glass", "hazel", "ivory", "jolly", "knotty"];
const THINGS = ["bench", "candle", "drum", "easel", "flask", "globe", "hammer", "inkwell", "jar", "kettle", "ladder"];
const COLOURS = ["#7a4b55", "#4b7a55", "#4b557a", "#7a704b"];
const STARTED = Date.parse("2026-01-05T08:00:00.000Z");
const SECONDS_PER_JOB = 40;
const FAILURES_PER_BATCH = 3;

type Stages = Batch["stages"];
type Outcome = "done" | "failed" | "queued";
type Kind = {
  name: string;
  batches: number;
  stages: Stages;
  outcome: (step: string, nth: number) => Outcome;
  stop?: string;
};

const drawn = (name: string, more: Partial<Stages[number]> = {}) =>
  stage(name, { params: { files: ["concept.png"] }, ...more });
const made = (name: string, needs: string[]) => stage(name, { needs });
const done = (): Outcome => "done";

const FULL = [
  drawn("concept"),
  drawn("cutout", { needs: ["concept"], gate: "owner" }),
  made("shape", ["cutout"]),
  made("game", ["shape"]),
];

const KINDS: Kind[] = [
  { name: "finished", batches: 6, stages: FULL, outcome: done },
  { name: "at-the-gate", batches: 4, stages: FULL, outcome: done },
  {
    name: "sketched",
    batches: 3,
    stages: [stage("preview", { gate: "owner", params: { files: ["concept-1.png", "concept-2.png"] } })],
    outcome: done,
  },
  {
    name: "half-drawn",
    batches: 3,
    stages: [drawn("concept"), drawn("views", { needs: ["concept"] })],
    outcome: (step, nth) => (step === "concept" && nth % 2 === 0 ? "done" : "queued"),
  },
  {
    name: "cracked",
    batches: 2,
    stages: [stage("shape"), made("texture", ["shape"])],
    outcome: (step, nth) => (step === "shape" && nth < FAILURES_PER_BATCH ? "failed" : "done"),
  },
  {
    name: "varnished",
    batches: 2,
    stages: [drawn("varnish"), made("polish", ["varnish"])],
    outcome: (step) => (step === "varnish" ? "done" : "queued"),
  },
  {
    name: "untouched",
    batches: 1,
    stages: [drawn("concept")],
    outcome: () => "queued",
  },
  {
    name: "halted",
    batches: 1,
    stages: [drawn("concept"), made("shape", ["concept"])],
    outcome: (step) => (step === "concept" ? "done" : "queued"),
    stop: "the glaze is wrong",
  },
];

const BATCHES = KINDS.flatMap((kind) => Array.from({ length: kind.batches }, (_, nth) => ({ kind, nth })));
const ASSETS_IN_FIRST_BATCHES = 26;
const FIRST_BATCHES = 14;
const sizeOf = (index: number) => (index < FIRST_BATCHES ? ASSETS_IN_FIRST_BATCHES : ASSETS_IN_FIRST_BATCHES - 1);
export const LARGE = {
  batches: BATCHES.length,
  assets: BATCHES.reduce((sum, _, index) => sum + sizeOf(index), 0),
};

const nameOf = (nth: number) =>
  `${LOOKS[nth % LOOKS.length]}-${THINGS[Math.floor(nth / LOOKS.length) % THINGS.length]}-${String(nth).padStart(3, "0")}`;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const moment = (seconds: number) => new Date(STARTED + seconds * 1000).toISOString();

function write(path: string, content: Buffer | string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function recordOfOneRealRun(): StageRecord {
  const world = makeWorld();
  addBatch(world, batch(world, "one", ["sample"], [stage("concept")]));
  cli(world, "run");
  const record = readManifestJson(world, "sample").rounds.r1?.stages.concept as unknown as StageRecord;
  const { run: _run, ...kept } = record;
  return kept;
}

class LargeStore {
  readonly world: World = makeWorld();
  readonly reviews: Review[] = [];
  readonly events: string[] = [];
  readonly sample = recordOfOneRealRun();
  readonly pictures: Buffer[];
  jobs = 0;

  constructor(pictures: Buffer[]) {
    this.pictures = pictures;
  }

  addBatch({ kind, nth }: (typeof BATCHES)[number], firstAsset: number, size: number) {
    const name = `${kind.name}-${nth + 1}`;
    const names = Array.from({ length: size }, (_, at) => nameOf(firstAsset + at));
    const spec = batch(this.world, name, names, kind.stages);
    const entry = {
      version: 2,
      added_at: moment(firstAsset),
      batch: spec,
      state: kind.stop ? "stopped" : "queued",
      ...(kind.stop ? { stop: { reason: kind.stop, at: moment(firstAsset) } } : {}),
    };
    write(join(this.world.store, "_pipeline", "queue", `${name}.json`), JSON.stringify(entry));
    for (const at of names.keys()) this.runAsset(spec, at, kind);
  }

  private runAsset(spec: Batch, at: number, { name, outcome }: Kind) {
    const alone = { ...spec, assets: spec.assets.slice(at, at + 1) };
    const id = alone.assets[0]?.id ?? "";
    const manifest: Manifest = {
      version: 2,
      project: spec.project,
      id,
      kind: "prop",
      rounds: { r1: { created_at: moment(this.jobs), stages: {} } },
    } as Manifest;
    const next = () =>
      planBatch(this.world.store, alone, new Map([[id, manifest]]), new Map()).find(
        (plan) => plan.kind === "runnable" && !plan.previous && outcome(plan.stage, at) !== "queued",
      );
    for (let plan = next(); plan?.kind === "runnable"; plan = next()) {
      const record = this.produce(spec, plan, outcome(plan.stage, at) === "failed");
      const isGated = spec.stages.find((each) => each.stage === plan.stage)?.gate === "owner";
      if (isGated && name === "finished") this.approve(id, plan.stage, record);
      (manifest.rounds.r1 as Manifest["rounds"][string]).stages[plan.stage] = record;
    }
    write(join(this.world.store, id, "manifest.json"), JSON.stringify(manifest));
  }

  private produce(spec: Batch, plan: StagePlan & { kind: "runnable" }, fails: boolean): StageRecord {
    const files = fails ? [] : ((plan.identity.params.files as string[] | undefined) ?? [`${plan.stage}.txt`]);
    const outputs = files.map((file, nth) => {
      const path = `${plan.stage}/r1/${file}`;
      const picture = this.pictures[(this.jobs + nth) % this.pictures.length] as Buffer;
      const bytes = file.endsWith(".png") ? picture : Buffer.from(`${plan.stage} of ${plan.asset}`);
      write(join(this.world.store, plan.asset, path), bytes);
      return [path, sha256(bytes)];
    });
    const at = this.jobs * SECONDS_PER_JOB;
    this.announce(spec, plan, "running", at);
    this.announce(spec, plan, fails ? "failed" : "checked", at + SECONDS_PER_JOB);
    this.jobs += 1;
    return {
      ...this.sample,
      job_key: plan.key,
      inputs: plan.identity.inputs,
      params: plan.identity.params,
      outputs: Object.fromEntries(outputs),
      state: fails ? "failed" : "checked",
      ...(fails ? { error: "the mesh has a hole" } : {}),
    };
  }

  private announce(
    spec: Batch,
    { asset, stage: step, key }: StagePlan & { kind: "runnable" },
    state: string,
    at: number,
  ) {
    this.events.push(
      JSON.stringify({
        at: moment(at),
        type: `thurcast.stage.${state}`,
        subject: `${asset}/${step}`,
        key: `${spec.name}/${key}/${state}`,
        correlation: spec.name,
        data: { batch: spec.name, asset, stage: step, round: "r1", worker: "fake", job_key: key, state },
      }),
    );
  }

  private approve(asset: string, step: string, record: StageRecord) {
    record.state = "approved";
    this.reviews.push({
      asset,
      round: "r1",
      stage: step,
      decision: "approved",
      comment: "",
      by: "owner",
      at: moment(this.jobs * SECONDS_PER_JOB),
      outputs: record.outputs,
    });
  }

  finish() {
    const pipeline = join(this.world.store, "_pipeline");
    write(join(pipeline, "reviews.json"), JSON.stringify({ version: 2, entries: this.reviews }));
    write(join(pipeline, "events.jsonl"), `${this.events.join("\n")}\n`);
  }
}

export async function largeStore(): Promise<{ world: World; jobs: number }> {
  const store = new LargeStore(await Promise.all(COLOURS.map((colour) => flatPng(colour))));
  let assets = 0;
  BATCHES.forEach((each, index) => {
    store.addBatch(each, assets, sizeOf(index));
    assets += sizeOf(index);
  });
  store.finish();
  return { world: store.world, jobs: store.jobs };
}
