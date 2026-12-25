import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MODELS, modelOf } from "../../src/models.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import { stepsReport } from "../../src/steps.ts";
import {
  addBatch,
  batch,
  CARD,
  cli,
  cliJson,
  fakeWorker,
  leaveARunningJob,
  makeWorld,
  readManifestJson,
  stage,
  tempDir,
  type World,
} from "./support.ts";

const KLEIN = {
  repository: "black-forest-labs/FLUX.2-klein-4B",
  revision: "e7b7dc27f91deacad38e78976d1f2b499d76a294",
};
const NOTHING_BILLED = { usd: 0, basis: "this computer: nothing billed" };

function present<T>(value: T | undefined): T {
  assert.ok(value !== undefined, "expected a value, found none");
  return value;
}

const recordOf = (world: World, name = "concept") =>
  present(readManifestJson(world, "lantern").rounds.r1?.stages[name]);
const runOf = (world: World, name?: string) => present(recordOf(world, name).run);

function ran(params: Record<string, unknown>, { vram = 6000, placement = "local" as "local" | "cpu" } = {}): World {
  const world = makeWorld();
  const workers = { fake: fakeWorker(world, vram) };
  const added = addBatch(
    world,
    batch(world, "b1", ["lantern"], [stage("concept", { params, placement })], { workers }),
  );
  assert.equal(added.code, 0, added.stderr);
  cli(world, "run");
  return world;
}

test("a local GPU step records its batch, its times, who started it, this computer's card and that nothing was billed", () => {
  const run = runOf(ran({ sleep_ms: 50 }));
  const { started_at, ended_at, seconds, ...facts } = run;
  assert.deepEqual(facts, {
    batch: "b1",
    attempts: 1,
    started_by: { kind: "agent", name: "an agent on the command line" },
    where: { place: "this-computer", placement: "local", gpu: CARD },
    cost: NOTHING_BILLED,
  });
  assert.equal(seconds, (Date.parse(present(ended_at)) - Date.parse(present(started_at))) / 1000);
  assert.ok(present(seconds) >= 0.05);
});

test("a step on the CPU says so and names no GPU", () => {
  const onTheCpu = { place: "this-computer", placement: "cpu", cpu: true };
  assert.deepEqual(runOf(ran({}, { placement: "cpu" })).where, onTheCpu);
  assert.deepEqual(runOf(ran({}, { vram: 0 })).where, { ...onTheCpu, placement: "local" });
});

test("the card a worker reports wins over the one the runner asked for", () => {
  const device = { name: "NVIDIA RTX A6000", memory_mib: 49152 };
  assert.deepEqual(runOf(ran({ device })).where?.gpu, device);
});

test("a known model has its name and licence, an unknown one only what the worker reported", () => {
  const known = runOf(ran({ model_revision: `${KLEIN.repository}@${KLEIN.revision}` }));
  assert.deepEqual(known.model, { name: "FLUX.2 klein 4B", ...KLEIN, licence: "Apache-2.0" });
  assert.deepEqual(runOf(ran({ model_revision: "example/unknown@0123456789" })).model, {
    repository: "example/unknown",
    revision: "0123456789",
  });
  assert.deepEqual(runOf(ran({ model_revision: `${KLEIN.repository}@0123456789` })).model, {
    repository: KLEIN.repository,
    revision: "0123456789",
  });
  assert.equal(runOf(ran({})).model, undefined);
});

test("a failed step keeps what its worker reported and has its run", () => {
  const reported = `${KLEIN.repository}@${KLEIN.revision}`;
  const record = recordOf(ran({ fail: "out of memory", model_revision: reported, metrics: { peak_vram_mib: 8000 } }));
  assert.equal(record.state, "failed");
  assert.equal(record.provenance.model_revision, reported);
  assert.deepEqual(record.provenance.tool_versions, { fake: "1.0.0" });
  assert.equal(record.metrics?.peak_vram_mib, 8000);
  assert.equal(record.run?.model?.licence, "Apache-2.0");
  assert.equal(record.run?.batch, "b1");
  assert.ok(present(record.run?.seconds) >= 0);
});

test("a step that could not start has no time, place or cost", () => {
  const record = recordOf(ran({}, { vram: 999_999 }));
  assert.equal(record.state, "failed");
  assert.deepEqual(Object.keys(present(record.run)).sort(), ["batch", "started_by"]);
});

test("a retry that cannot start keeps the record of the attempt that ran", () => {
  const world = ran({ fail: "out of memory", model_revision: `${KLEIN.repository}@${KLEIN.revision}` });
  const first = recordOf(world);
  const smi = join(present(world.env.PATH), "nvidia-smi");
  writeFileSync(smi, "#!/bin/sh\nexit 1\n");
  cli(world, "run");
  const second = recordOf(world);
  assert.match(second.error ?? "", /no local card was found/);
  assert.deepEqual([second.run, second.provenance], [first.run, first.provenance]);
});

test("each form a worker names a pinned model in gives its full revision and its licence", () => {
  const forms = {
    [`flux2-klein-4b@${KLEIN.revision}`]: ["FLUX.2 klein 4B", "Apache-2.0"],
    "VAST-AI/TripoSG@2c1c516d": ["TripoSG", "MIT"],
    "onnx-community/BiRefNet-ONNX/onnx/model_fp16.onnx@534d3c82d3bb8b2f0867db6dfbc3a525b8e42f67": ["BiRefNet", "MIT"],
  };
  for (const [reported, [name, licence]] of Object.entries(forms)) {
    const model = modelOf(reported);
    assert.deepEqual([model?.name, model?.licence, model?.revision?.length], [name, licence, 40], reported);
  }
  assert.deepEqual(modelOf("some-model"), { name: "some-model" });
  assert.deepEqual(modelOf(KLEIN.revision), { revision: KLEIN.revision });
});

test("a Python stage reports its model with the revision it recorded, and none when it drew nothing", () => {
  const reportedFor = (metrics: object) => {
    const dir = tempDir("python-stage");
    const python = join(dir, "python");
    const state = JSON.stringify({ stages: { concept: { status: "done", metrics } } });
    writeFileSync(python, `#!/bin/sh\n[ "$1" = --version ] || printf '%s' '${state}' > "$3/asset.json"\n`, {
      mode: 0o755,
    });
    const job = {
      version: 2,
      job_key: "0".repeat(64),
      asset: "lantern",
      round: "r1",
      stage: "concept",
      inputs: {},
      params: {},
      tool: { name: "thurcast-python", version: "0.1.0" },
      image: null,
      assetgen_commit: "testcommit",
      output_dir: "out",
    };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    const wrapper = join(import.meta.dirname, "..", "..", "src", "runner", "workers", "python-stage.ts");
    const done = spawnSync(process.execPath, [wrapper, python, join(dir, "job.json")], { encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).model_revision;
  };
  assert.equal(reportedFor({ model: "flux2-klein-4b", revision: KLEIN.revision }), `flux2-klein-4b@${KLEIN.revision}`);
  assert.equal(reportedFor({ model: "none", redrawn: false }), null);
});

test("a step that is run again counts its attempts", () => {
  const world = ran({ fail: "out of memory" });
  cli(world, "run");
  assert.equal(runOf(world).attempts, 2);
});

test("a result left by a runner that died keeps its start and claims no end", async () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["lantern"], [stage("concept", { params: { sleep_ms: 60_000 } })]));
  await leaveARunningJob(world);
  const left = recordOf(world);
  const result = {
    version: 2,
    job_key: left.job_key,
    status: "ok",
    outputs: { "concept.txt": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae" },
    metrics: {},
    model_revision: null,
    tool_versions: {},
  };
  const folder = join(world.store, "_pipeline", "jobs", left.job_key);
  writeFileSync(join(folder, "out", "concept.txt"), "foo");
  writeFileSync(join(folder, "result.json"), JSON.stringify(result));
  cli(world, "run");
  assert.equal(recordOf(world).state, "checked");
  assert.deepEqual(runOf(world), left.run);
  assert.equal(runOf(world).ended_at, undefined);
});

test("a manifest from before the run was recorded is skipped, verified and reported without invented facts", () => {
  const world = ran({});
  const path = join(world.store, "lantern", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const record = manifest.rounds.r1.stages.concept;
  delete record.run;
  record.provenance.model_revision = "example/unknown@0123456789";
  writeFileSync(path, JSON.stringify(manifest));

  const again = cliJson<RunReport>(world, "run");
  assert.deepEqual([again.report.ran, again.report.skipped], [0, 1]);
  assert.equal(cli(world, "verify").code, 0);
  assert.equal(recordOf(world).run, undefined);
  const [step] = stepsReport(world.store).assets[0]?.runs[0]?.steps ?? [];
  assert.equal(step?.run, undefined);
  assert.equal(step?.model_revision, "example/unknown@0123456789");
});

test("the run is reported as the manifest stores it, and enters no job key", () => {
  const world = ran({});
  const [step] = stepsReport(world.store).assets[0]?.runs[0]?.steps ?? [];
  assert.deepEqual(step?.run, runOf(world));
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 0);
  assert.equal(recordOf(world).job_key, recordOf(ran({})).job_key);
});

test("every model pinned in the Python code is in the registry at that revision", () => {
  const repository = join(import.meta.dirname, "..", "..", "..");
  const PIN = /"([\w.-]+\/[\w.-]+)",\s*"([0-9a-f]{40})"/g;
  const files = [
    "workers/klein/thurcast_klein/flux.py",
    "workers/klein/thurcast_klein/flux3_pins.py",
    "src/thurcast/stages/concept.py",
    "src/thurcast/stages/cutout.py",
    "src/thurcast/stages/shape.py",
  ];
  const constant = /REPO = "(.+)"\nREVISION = "(.+)"/;
  const pins = files.flatMap((file) => {
    const text = readFileSync(join(repository, file), "utf8");
    return [...text.matchAll(PIN), ...(constant.exec(text) ? [present(constant.exec(text) ?? undefined)] : [])];
  });
  assert.equal(pins.length, 7);
  for (const [, repo, revision] of pins)
    assert.ok(
      MODELS.some((model) => model.repository === repo && model.revision === revision),
      `${repo}@${revision} is not in core/src/models.ts`,
    );
});
