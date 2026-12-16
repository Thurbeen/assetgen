import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ContractError } from "../../src/contract.ts";
import { parseBatch, parseJob, parseManifestV2, parseReviews, SCHEMAS } from "../../src/documents.ts";
import { jobKey } from "../../src/runner/key.ts";
import { crateManifest } from "../fixture-store.ts";
import { batch, makeWorld, stage } from "./support.ts";

const sha = (digit: string) => digit.repeat(64);
const identity = {
  stage: "concept",
  asset: "anvil",
  inputs: { "views/back.png": sha("a") },
  params: { steps: 4, prompt: "an anvil" },
  tool: { name: "klein", version: "1.0.0" },
  image: `sha256:${sha("b")}`,
};

test("the job key is the same whatever the order of the fields", () => {
  const shuffled = {
    image: identity.image,
    tool: { version: "1.0.0", name: "klein" },
    params: { prompt: "an anvil", steps: 4 },
    inputs: identity.inputs,
    asset: "anvil",
    stage: "concept",
  };
  assert.equal(jobKey(shuffled), jobKey(identity));
  assert.match(jobKey(identity), /^[0-9a-f]{64}$/);
});

test("the job key changes with the stage, the asset, an input hash, a param, the tool version and the image digest", () => {
  const changed = [
    { ...identity, stage: "views" },
    { ...identity, asset: "barrel" },
    { ...identity, inputs: { "views/back.png": sha("c") } },
    { ...identity, inputs: { "views/left.png": sha("a") } },
    { ...identity, params: { ...identity.params, steps: 5 } },
    { ...identity, tool: { name: "klein", version: "1.0.1" } },
    { ...identity, image: `sha256:${sha("d")}` },
    { ...identity, image: null },
  ];
  const keys = new Set([identity, ...changed].map(jobKey));
  assert.equal(keys.size, changed.length + 1);
});

test("the job key does not change with the round, the commit or where the job is placed", () => {
  const withMore = { ...identity, round: "r9", assetgen_commit: "abc", placement: "local" };
  assert.equal(jobKey(withMore), jobKey(identity));
});

test("a manifest stage can be failed and then names its error", () => {
  const manifest = crateManifest();
  const concept = manifest.rounds.r1.stages.concept;
  const failed = {
    ...manifest,
    rounds: {
      r1: {
        ...manifest.rounds.r1,
        stages: { concept: { ...concept, state: "failed", error: "out of memory", outputs: {} } },
      },
    },
  };
  assert.equal(parseManifestV2(failed, "m").rounds.r1?.stages.concept?.error, "out of memory");
});

test("a review decides on the files it names and can pass QA", () => {
  const entry = {
    asset: "anvil",
    round: "r1",
    stage: "views",
    decision: "qa-passed",
    comment: "",
    outputs: { "views/r1/back.png": sha("a") },
    by: "qa",
    at: "2026-12-16T10:00:00Z",
  };
  assert.equal(parseReviews({ version: 2, entries: [entry] }, "r").entries.length, 1);
  assert.throws(() => parseReviews({ version: 2, entries: [{ ...entry, decision: "maybe" }] }, "r"), ContractError);
});

test("a job without the field its key hashes is refused", () => {
  const job = {
    version: 2,
    job_key: sha("a"),
    asset: "anvil",
    round: "r1",
    stage: "concept",
    inputs: {},
    params: {},
    tool: identity.tool,
    image: null,
    assetgen_commit: "abc",
    output_dir: "out",
  };
  assert.equal(parseJob(job, "j").stage, "concept");
  const { tool: _tool, ...withoutTool } = job;
  assert.throws(
    () => parseJob(withoutTool, "j"),
    (error: ContractError) => error.fields.includes("/tool"),
  );
});

test("a batch with an unknown placement or gate is refused with the field named", () => {
  const world = makeWorld();
  const good = batch(world, "b1", ["anvil"], [stage("concept")]);
  assert.equal(parseBatch(good, "b").name, "b1");
  assert.throws(
    () => parseBatch({ ...good, stages: [{ ...stage("concept"), placement: "moon" }] }, "b"),
    (error: ContractError) => error.fields.includes("/stages/0/placement"),
  );
  assert.throws(
    () => parseBatch({ ...good, stages: [{ ...stage("concept"), gate: "vibes" }] }, "b"),
    (error: ContractError) => error.fields.includes("/stages/0/gate"),
  );
});

const SCHEMA_DIR = join(import.meta.dirname, "..", "..", "schemas");

function resolved(node: unknown, defs: Record<string, unknown>): unknown {
  if (Array.isArray(node)) return node.map((item) => resolved(item, defs));
  if (typeof node !== "object" || node === null) return node;
  const ref = (node as { $ref?: unknown }).$ref;
  if (typeof ref === "string") {
    const name = ref.replace("common.schema.json#/$defs/", "");
    assert.ok(name in defs, `${ref} is not defined`);
    return resolved(defs[name], defs);
  }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolved(value, defs)]));
}

test("the schema files share their common types through $defs and resolve to the validated schemas", () => {
  const common = JSON.parse(readFileSync(join(SCHEMA_DIR, "common.schema.json"), "utf8")) as {
    $defs: Record<string, unknown>;
  };
  for (const name of ["sha256", "store_path", "timestamp", "image_digest", "hashed_files", "tool"])
    assert.ok(name in common.$defs, name);
  const manifest = readFileSync(join(SCHEMA_DIR, "manifest.schema.json"), "utf8");
  assert.match(manifest, /common\.schema\.json#\/\$defs\/sha256/);
  assert.doesNotMatch(manifest, /\^\[0-9a-f\]\{64\}\$/);
  for (const file of readdirSync(SCHEMA_DIR).filter((f) => f !== "common.schema.json")) {
    const {
      $schema: _schema,
      $id: _id,
      ...body
    } = JSON.parse(readFileSync(join(SCHEMA_DIR, file), "utf8")) as Record<string, unknown>;
    const name = file.replace(".schema.json", "") as keyof typeof SCHEMAS;
    assert.deepEqual(resolved(body, common.$defs), JSON.parse(JSON.stringify(SCHEMAS[name])), file);
  }
});
