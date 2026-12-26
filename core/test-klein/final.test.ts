import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type FinalReport, FINAL_MODELS } from "../src/final.ts";
import { pickDesign } from "../src/gate-1.ts";
import { addReference } from "../src/references/library.ts";
import { createAsset } from "../src/references/create.ts";
import { decideDirection, proposeDirection } from "../src/references/direction.ts";
import type { DryRun } from "../src/rental/dry-run.ts";
import { readQueue, writeEntry } from "../src/runner/queue.ts";
import { recordReview } from "../src/runner/reviews.ts";
import type { RunReport } from "../src/runner/runner.ts";
import type { KleinParams } from "../src/workers/klein/schema.ts";
import { flatPng } from "../test/references/pictures.ts";
import {
  creations,
  enabled,
  fakeKeychain,
  instanceRecords,
  startProvider,
  writeSettings,
} from "../test/rental/support.ts";
import { CLI, cli, cliJson, cliStart, readManifestJson, type World } from "../test/runner/support.ts";
import { PROFILE, PYTHON, run, WORKER_DIR, world as emptyWorld } from "./support.ts";

const A40 = "NVIDIA A40";
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"0".repeat(64)}`;
const TOKEN = "hf_made_up_for_this_test";
const PROJECT = {
  ...PROFILE,
  kinds: {
    ...PROFILE.kinds,
    walker: { body: "humanoid" as const, animated: true, views: ["back" as const] },
    beast: { body: "creature" as const, animated: true, views: ["back" as const] },
    icon: { body: "object" as const, square: true, flat: true, views: [] },
  },
};

async function previewed(t: TestContext, { drawn = true } = {}) {
  const { world, worker } = await emptyWorld();
  const { store } = world;
  const ready = { state: "ready", pinned: true, by: "a person" } as const;
  const figure = await addReference(store, { ...ready, bytes: await flatPng("#d9541e"), title: "Clay walker" });
  const clay = await addReference(store, { ...ready, bytes: await flatPng("#205080"), title: "Clay sample" });
  const { version } = await proposeDirection(
    store,
    { style: "Soft painted clay", palette: [{ name: "teal", hex: "#1fb5a8" }], do: [], dont: [] },
    "an agent",
  );
  await decideDirection(store, version, "confirmed", "a person");
  const asked = [
    { id: "walker", kind: "walker", prompt: "A clay walker with a staff", designs: 2, subject: figure.id },
    { id: "beast", kind: "beast", prompt: "A six-legged clay beast", designs: 2 },
    { id: "lamp", kind: "icon", prompt: "A clay lamp", designs: 2 },
  ];
  for (const asset of asked) {
    const { batch } = await createAsset(store, PROJECT, asset);
    const entry = readQueue(store).find((queued) => queued.batch.name === batch);
    const klein = entry?.batch.workers.klein;
    assert.ok(entry && klein?.transport.kind === "http");
    klein.transport.url = worker.url;
    writeEntry(store, entry);
  }
  if (drawn) assert.deepEqual((await run(world)).failed, []);
  const project = join(world.env.HOME ?? "", "project.json");
  writeFileSync(project, JSON.stringify(PROJECT));
  const provider = await startProvider(t, { prices: { [A40]: { secure: 0.59, community: 0.35 } } });
  writeSettings(world, enabled(provider));
  world.env.RUNPOD_API_KEY = "test-key";
  const keychain = fakeKeychain(t, world.env);
  assert.equal(saveToken(world).code, 0);
  return { keychain, world, project, provider, figure, clay };
}

function saveToken(world: World, token = TOKEN) {
  const done = spawnSync(process.execPath, [CLI, "secret", "save", "huggingface"], {
    env: world.env,
    input: `${token}\n`,
    encoding: "utf8",
  });
  return { code: done.status, said: done.stdout + done.stderr };
}

const pick = (world: World, asset: string, design = 2) =>
  pickDesign(world.store, { asset, round: "r1", design, by: "owner", profile: PROJECT });

const queueFinal = (world: World, project: string, ...more: string[]) =>
  cliJson<{ added: string; assets: string[]; warning?: string }>(
    world,
    "final",
    "queue",
    "--project",
    project,
    "--revision",
    REVISION,
    ...more,
  );

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((file) => join(folder, file))
    .filter((file) => statSync(file).isFile());
}

test("the final stage redraws every picked preview on one rented machine, from the preview, its subject and its samples", async (t) => {
  const { world, project, provider, figure, clay } = await previewed(t);
  for (const asset of ["walker", "beast", "lamp"]) pick(world, asset);

  const queued = queueFinal(world, project);
  assert.equal(queued.code, 0, queued.stderr);
  assert.deepEqual(queued.report.assets.sort(), ["beast", "lamp", "walker"]);
  const dry = cliJson<DryRun>(world, "run", "--dry-run");
  assert.ok(dry.report.projected_cost > 0);
  assert.equal(dry.report.rentals[0]?.jobs, 3);
  assert.equal(creations(await provider.state()).length, 0);

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.deepEqual(state.pods, []);
  assert.equal(state.completed.length, 3);
  const record = readManifestJson(world, "walker").rounds["final-1"]?.stages.final;
  assert.equal(record?.state, "checked");
  assert.deepEqual(Object.keys(record?.outputs ?? {}), ["final/final-1/final.png"]);
  const params = record?.params as unknown as KleinParams;
  assert.equal(params.model, "flux-3-image-klein");
  assert.deepEqual(params.draws[0]?.references, [
    "preview/design-2.png",
    `references/${figure.id}-1.png`,
    `references/${clay.id}-1-swatch.png`,
  ]);
  assert.deepEqual(Object.keys(record?.inputs ?? {}).sort(), [...(params.draws[0]?.references ?? [])].sort());

  const report = cliJson<FinalReport>(world, "final", "report", "--batch", queued.report.added);
  assert.equal(report.report.images.length, 3);
  assert.match(report.report.images[0]?.preview ?? "", /preview\/r1\/design-2\.png$/);
  assert.ok((report.report.cost_per_image ?? 0) > 0);
  assert.equal(((report.report.cost_per_image ?? 0) * 3).toFixed(9), report.report.cost.toFixed(9));
  assert.match(report.report.licence.name, /FLUX Kommunity License/);
});

test("a character and a creature are asked for the rest pose, a flat icon is not", async (t) => {
  const { world, project } = await previewed(t);
  for (const asset of ["walker", "beast", "lamp"]) pick(world, asset);
  const { report } = queueFinal(world, project);
  const assets = readQueue(world.store).flatMap(({ batch }) => (batch.name === report.added ? batch.assets : []));
  const promptOf = (id: string) =>
    assets.flatMap((asset) => (asset.id === id ? (asset.params.final as KleinParams).draws : []))[0]?.prompt ?? "";
  assert.match(promptOf("walker"), /A pose/);
  assert.match(promptOf("walker"), /weapon|held item/);
  assert.match(promptOf("beast"), /neutral|rest/);
  assert.match(promptOf("beast"), /number of limbs/);
  assert.doesNotMatch(promptOf("lamp"), /pose|limbs/);
  for (const id of ["walker", "beast", "lamp"]) assert.match(promptOf(id), /first image/);
});

test("a concept is made straight from a list: a file or an idea as subject, or words alone, at the size asked for", async (t) => {
  const { world, project, provider, figure } = await previewed(t, { drawn: false });
  const folder = join(project, "..");
  writeFileSync(join(folder, "scout.png"), await flatPng("#336699"));
  writeFileSync(join(folder, "clay.png"), await flatPng("#aa5522"));
  const listed = (images: object[]) => {
    const file = join(folder, "list.json");
    writeFileSync(file, JSON.stringify({ images }));
    return file;
  };
  const scout = { id: "scout", kind: "walker", prompt: "A clay scout", width: 896, height: 1120, seed: 5 };
  const lamp = { id: "blue-lamp", kind: "icon", prompt: "A blue clay lamp", width: 512, height: 512 };
  const refusedFor = (row: object) => queueRefused(world, project, "--list", listed([{ ...scout, ...row }]));
  assert.match(refusedFor({ subject: "gone.png" }), /scout: gone.png is neither a ready idea nor/);
  assert.match(refusedFor({ width: 900 }), /width/);
  assert.match(refusedFor({ kind: "unknown" }), /kind unknown is not in the project/);
  assert.match(refusedFor({ subject: "scout.png", styles: ["scout.png"] }), /scout: scout.png is given twice/);
  mkdirSync(join(folder, "folder.png"));
  writeFileSync(join(folder, "words.png"), "not a picture");
  for (const subject of ["folder.png", "words.png"])
    assert.match(refusedFor({ subject }), new RegExp(`scout: ${subject} is neither a ready idea nor`));
  const pictured = { ...scout, subject: "scout.png" };
  assert.match(queueRefused(world, project, "--list", listed([pictured, pictured])), /scout/);
  assert.equal(existsSync(join(world.store, "scout")), false);

  const queued = queueFinal(
    world,
    project,
    "--list",
    listed([
      { ...scout, subject: "scout.png", styles: ["clay.png"] },
      { ...scout, id: "guard", subject: figure.id.slice(0, 4) },
      lamp,
    ]),
  );
  assert.equal(queued.code, 0, queued.stderr);
  const ran = cliJson<RunReport>(world, "run", "--batch", queued.report.added);

  assert.equal(ran.code, 0, ran.stderr + JSON.stringify(ran.report));
  assert.equal((await provider.state()).completed.length, 3);
  const recordOf = (asset: string) => {
    const record = readManifestJson(world, asset).rounds[queued.report.added]?.stages.final;
    assert.ok(record, `${asset} was drawn`);
    return { inputs: Object.values(record.inputs), params: record.params as unknown as KleinParams };
  };
  const drawn = recordOf("scout");
  assert.deepEqual([drawn.params.width, drawn.params.height, drawn.params.seed], [896, 1120, 5]);
  const sha256Of = (name: string) =>
    createHash("sha256")
      .update(readFileSync(join(folder, name)))
      .digest("hex");
  assert.deepEqual(drawn.inputs.sort(), [sha256Of("scout.png"), sha256Of("clay.png")].sort());
  const said = drawn.params.draws[0]?.prompt ?? "";
  assert.match(said, /first image.*A clay scout.*A pose.*change it and keep the design.*second image/);
  assert.doesNotMatch(said, /silhouette/);
  assert.deepEqual(recordOf("guard").inputs, [figure.picture?.stills[0]?.sha256]);
  const icon = recordOf("blue-lamp").params;
  assert.deepEqual([icon.width, icon.height, icon.draws[0]?.references], [512, 512, []]);
  assert.doesNotMatch(icon.draws[0]?.prompt ?? "", /Redraw|first image/);
  const { report } = cliJson<FinalReport>(world, "final", "report", "--batch", queued.report.added);
  assert.deepEqual(
    report.images.map(({ preview }) => preview),
    [null, null, null],
  );
});

test("the pose chosen for a subject reaches the final prompt, from a list and from a picked preview", async (t) => {
  const { world, project, figure } = await previewed(t);
  const list = join(project, "..", "poses.json");
  const row = { prompt: "A clay animal", subject: figure.id };
  const images = [
    { ...row, id: "two", kind: "beast", pose: "two-legs" },
    { ...row, id: "four", kind: "beast", pose: "four-legs" },
    { ...row, id: "drawn", kind: "beast", pose: "as-drawn" },
    { ...row, id: "usual", kind: "walker" },
  ];
  const promptsOf = (name: string) =>
    Object.fromEntries(
      readQueue(world.store)
        .flatMap(({ batch }) => (batch.name === name ? batch.assets : []))
        .map(({ id, params }) => [id, (params.final as KleinParams).draws[0]?.prompt ?? ""]),
    );
  writeFileSync(list, JSON.stringify({ images }));
  const { two, four, drawn, usual } = promptsOf(queueFinal(world, project, "--list", list).report.added);
  for (const prompt of [two, usual]) assert.match(prompt ?? "", /draw it standing straight and still on its two legs/);
  assert.match(four ?? "", /draw it after it has come down onto all fours.*/);
  assert.doesNotMatch(drawn ?? "", /rest pose|A pose|change the pose/i);
  assert.match(drawn ?? "", /Keep its pose\./);
  assert.doesNotMatch(drawn ?? "", /silhouette/);

  pick(world, "walker");
  pick(world, "beast");
  const { walker, beast } = promptsOf(queueFinal(world, project).report.added);
  assert.match(walker ?? "", /draw it standing straight and still on its two legs/);
  for (const prompt of [walker, beast])
    assert.match(prompt ?? "", /Where the first image shows another pose or view, change it and keep the design/);

  writeFileSync(list, JSON.stringify({ images: [{ ...row, id: "lit", kind: "icon", pose: "two-legs" }] }));
  assert.match(queueRefused(world, project, "--list", list), /kind icon has no pose to choose/);
});

test("the token reaches the machine as a secret of the provider and nothing else, even when the machine prints it", async (t) => {
  const { world, project, provider } = await previewed(t);
  await provider.behave({ tell_secrets: true });
  pick(world, "walker");
  const queued = queueFinal(world, project);
  const ran = cli(world, "run");

  const {
    created: [created],
    booted,
    secrets,
  } = await provider.state();
  assert.equal(booted[0]?.HF_TOKEN, TOKEN);
  assert.deepEqual(secrets, []);
  assert.doesNotMatch(JSON.stringify(created), new RegExp(TOKEN));
  assert.match(String(created?.image), /@sha256:[0-9a-f]{64}$/);
  assert.match(String(created?.args), new RegExp(REVISION));
  assert.match(ran.stdout, /failed .*the machine said \*\*\*/);
  for (const file of filesUnder(world.store)) assert.equal(readFileSync(file).includes(TOKEN), false, file);
  assert.doesNotMatch(ran.stdout + ran.stderr + JSON.stringify(queued), new RegExp(TOKEN));
});

test("a token the machine prints while it works is hidden in the progress and the log of its job", async (t) => {
  const { world, project, provider } = await previewed(t);
  const running = { step: `reading ${TOKEN}`, quiet_seconds: 0, log: `loaded with ${TOKEN}` };
  await provider.behave({ running, never_finish: true });
  pick(world, "walker");
  queueFinal(world, project);
  const runner = cliStart(world, "run");
  const jobs = join(world.store, "_pipeline", "jobs");
  const textsNamed = (name: string) =>
    (existsSync(jobs) ? readdirSync(jobs) : [])
      .map((job) => join(jobs, job, name))
      .filter((file) => existsSync(file))
      .map((file) => readFileSync(file, "utf8"));
  const told = async (name: string, words: RegExp) => {
    for (const giveUpAt = Date.now() + 15_000; Date.now() < giveUpAt; await sleep(20)) {
      const text = textsNamed(name).find((each) => words.test(each));
      if (text !== undefined) return text;
    }
    throw new Error(`${name} never said ${words}`);
  };

  const progress = await told("progress.json", /reading/);
  const log = await told("worker.log", /loaded with/);
  await provider.behave({ never_finish: false });
  assert.equal(await runner.exited, 0);

  assert.match(progress, /reading \*\*\*/);
  assert.equal(log, "loaded with ***");
  for (const file of filesUnder(world.store)) assert.equal(readFileSync(file).includes(TOKEN), false, file);
});

test("a secret the provider would not delete is deleted by the next run or watchdog", async (t) => {
  const { world, project, provider } = await previewed(t);
  await provider.behave({ refuse_secret_delete: true });
  pick(world, "walker");
  queueFinal(world, project);
  const first = cli(world, "run");
  assert.match(first.stderr, /secret .* could not be deleted/);
  const { pods, secrets } = await provider.state();
  assert.deepEqual([pods.length, secrets.length], [0, 1]);

  await provider.behave({ refuse_secret_delete: false });
  assert.equal(cli(world, "rentals", "watchdog").code, 0);
  assert.deepEqual((await provider.state()).secrets, []);
});

test("a secret whose creation was never answered is found by its name and deleted", async (t) => {
  const { world, project, provider } = await previewed(t);
  await provider.behave({ lose_secret_answer: true });
  pick(world, "walker");
  queueFinal(world, project);
  const ran = cli(world, "run");
  const { created, secrets } = await provider.state();
  assert.deepEqual([created, secrets], [[], []]);
  assert.doesNotMatch(ran.stdout + ran.stderr, new RegExp(TOKEN));
});

test("a pick at gate 1 leaves a held rental alone and queues its own batch", async (t) => {
  const { world, project } = await previewed(t);
  pick(world, "walker");
  const { report } = queueFinal(world, project, "--hold");
  const heldAs = () => readQueue(world.store).find(({ batch }) => batch.name === report.added);
  const before = heldAs();
  const { queued } = pickDesign(world.store, {
    asset: "walker",
    round: "r1",
    design: 2,
    by: "owner",
    profile: PROJECT,
    batchA: {
      name: "a1",
      project: "Fixture",
      rental: {
        image: `ghcr.io/example/klein-worker@${DIGEST}`,
        gpu_type: A40,
        port: 8188,
        startup_seconds: 60,
        seconds_per_job: 30,
      },
    },
  });
  assert.notEqual(queued?.batch.name, report.added);
  assert.deepEqual(heldAs(), before);
});

test("a preview sent back after its final image was queued rents nothing", async (t) => {
  const { world, project, provider } = await previewed(t);
  pick(world, "walker");
  queueFinal(world, project);
  recordReview(world.store, {
    asset: "walker",
    round: "r1",
    stage: "preview",
    decision: "redo",
    comment: "another hat",
    by: "a person",
  });
  cli(world, "run");
  assert.deepEqual((await provider.state()).created, []);
});

const rentalOf = (world: World, name: string) =>
  readQueue(world.store).find(({ batch }) => batch.name === name)?.batch.workers.final?.rental;

test("any GPU asks for every listed type that holds the model, cheapest first, up to the highest price", async (t) => {
  const { world, project } = await previewed(t);
  pick(world, "lamp");
  const queue = (...more: string[]) => rentalOf(world, queueFinal(world, project, "--hold", ...more).report.added);
  const small = join(world.env.HOME ?? "", "small.json");
  writeFileSync(
    small,
    JSON.stringify({ images: [{ id: "small", kind: "icon", prompt: "A clay lamp", width: 512, height: 512 }] }),
  );
  const written = rentalOf(
    world,
    queueFinal(world, project, "--hold", "--list", small, "--any-gpu", "--as-written").report.added,
  );
  assert.equal(written?.gpu_type, A40);
  const prices = written?.fallback_gpus?.map(({ price_per_hour }) => price_per_hour ?? 0) ?? [];
  assert.deepEqual(
    prices,
    [...prices].sort((a, b) => a - b),
  );
  assert.equal(written?.max_price_per_hour, 2.19);
  const types = (rental: ReturnType<typeof rentalOf>) => rental?.fallback_gpus?.map(({ gpu_type }) => gpu_type) ?? [];
  assert.ok(types(written).includes("NVIDIA GeForce RTX 5090"));
  assert.ok(!types(queue("--any-gpu")).includes("NVIDIA GeForce RTX 5090"));
  assert.deepEqual(types(queue("--any-gpu", "--as-written", "--max-price", "0.7")), ["NVIDIA RTX A6000"]);
  assert.equal(queue("--as-written")?.fallback_gpus, undefined);
  const both = cli(world, "final", "queue", "--project", project, "--gpu", A40, "--any-gpu");
  assert.equal(both.code, 2);
  assert.match(both.stderr, /--gpu or --any-gpu/);
});

test("a batch of 150 icons drawn as written fits the batch limit on the dearest GPU", async (t) => {
  const { world, project } = await previewed(t, { drawn: false });
  const images = Array.from({ length: 150 }, (_, n) => ({
    id: `icon-${n}`,
    kind: "icon",
    prompt: "A clay lamp",
    width: 512,
    height: 512,
  }));
  const list = join(world.env.HOME ?? "", "icons.json");
  writeFileSync(list, JSON.stringify({ images }));
  const { added } = queueFinal(world, project, "--list", list, "--any-gpu", "--as-written").report;
  assert.equal(rentalOf(world, added)?.seconds_per_job, 16);
  const dry = cliJson<DryRun>(world, "run", "--dry-run", "--batch", added).report;
  assert.equal(dry.rentals[0]?.price_per_hour, 2.19);
  assert.equal(dry.rentals[0]?.max_cost, 2);
  assert.ok(dry.projected_cost < 2);
});

test("a prompt is drawn as written when asked, and rewritten otherwise", async (t) => {
  const { world, project } = await previewed(t);
  pick(world, "walker");
  const variantOf = (...more: string[]) => {
    const { report } = queueFinal(world, project, "--hold", ...more);
    const batch = readQueue(world.store).find((entry) => entry.batch.name === report.added)?.batch;
    return batch?.assets.map(({ params }) => (params.final as KleinParams).variant);
  };
  assert.deepEqual(variantOf(), ["large"]);
  assert.deepEqual(variantOf("--as-written"), ["large-as-written"]);
});

test("with no token nothing is rented, and the run says where to save it", async (t) => {
  const { world, project, provider } = await previewed(t);
  pick(world, "walker");
  queueFinal(world, project);
  world.env.THURCAST_SECRET_TOOL = "/nonexistent/secret-tool";

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 1);
  assert.match(ran.report.rentals[0]?.reason ?? "", /no Hugging Face token.*secret save huggingface/);
  assert.deepEqual(instanceRecords(world), []);
  assert.equal(creations(await provider.state()).length, 0);
});

test("a preview nobody picked is not drawn, and an agent over its cap queues a rental that rents nothing", async (t) => {
  const { world, project, provider } = await previewed(t);
  writeSettings(world, { ...enabled(provider), agentCap: 0 });
  assert.match(queueRefused(world, project), /no asset has a picked preview/);
  pick(world, "walker");
  assert.match(queueRefused(world, project, "--asset", "beast"), /beast has no picked preview/);
  world.env.FLEET_TASK = "made-up-task";
  assert.match(queueFinal(world, project).report.warning ?? "", /would be refused at the start: .*agent cap/);
  const ran = cliJson<RunReport>(world, "run");
  assert.match(ran.report.rentals[0]?.reason ?? "", /made-up-task may not rent this/);
  assert.equal(creations(await provider.state()).length, 0);
});

test("a held rental runs nothing until it is released, and an agent that releases it is warned and rents nothing over its cap", async (t) => {
  const { world, project, provider } = await previewed(t);
  writeSettings(world, { ...enabled(provider), agentCap: 0 });
  pick(world, "walker");
  world.env.FLEET_TASK = "made-up-task";
  const held = queueFinal(world, project, "--hold");
  assert.equal(held.code, 0, held.stderr);

  cli(world, "run", "--batch", held.report.added);
  assert.equal(creations(await provider.state()).length, 0);
  const released = cli(world, "resume", "--batch", held.report.added);
  assert.match(released.stdout, /warning: this would be refused at the start: .*agent cap/);
  cli(world, "run", "--batch", held.report.added);
  assert.equal(creations(await provider.state()).length, 0);

  writeSettings(world, enabled(provider));
  assert.equal(cli(world, "run", "--batch", held.report.added).code, 0);
  assert.equal((await provider.state()).completed.length, 1);
});

function queueRefused(world: World, project: string, ...more: string[]) {
  const done = cli(world, "final", "queue", "--project", project, "--revision", REVISION, ...more);
  assert.equal(done.code, 1, done.stdout);
  return done.stderr;
}

test("a final image waits for a person: its review is recorded for that image", async (t) => {
  const { world, project } = await previewed(t);
  pick(world, "walker");
  const { report } = queueFinal(world, project);
  cli(world, "run");
  const reportOf = () => cliJson<FinalReport>(world, "final", "report", "--batch", report.added).report;
  assert.equal(reportOf().images[0]?.reviewed_by, null);

  recordReview(world.store, {
    asset: "walker",
    round: "final-1",
    stage: "final",
    decision: "approved",
    comment: "",
    by: "a person",
  });

  assert.equal(reportOf().images[0]?.reviewed_by, "a person");
});

test("the worker pins the model the core names", () => {
  const pinned = spawnSync(
    PYTHON,
    [
      "-c",
      "from thurcast_klein.flux3_pins import MODELS; print({k: f'{p.repo}@{p.revision}' for k, p in MODELS.items()})",
    ],
    { cwd: WORKER_DIR, encoding: "utf8" },
  );
  for (const [name, { repo, revision }] of Object.entries(FINAL_MODELS))
    assert.ok(pinned.stdout.includes(`'${name}': '${repo}@${revision}'`), pinned.stdout + pinned.stderr);
});

test("a picture larger than the measured one is not sent to a card with less memory, and sets the estimate", async (t) => {
  const { world, project } = await previewed(t, { drawn: false });
  const list = join(world.env.HOME ?? "", "large.json");
  const image = (id: string, side: number) => ({ id, kind: "icon", prompt: "A clay lamp", width: side, height: side });
  writeFileSync(list, JSON.stringify({ images: [image("small", 512), image("large", 2048)] }));
  const { added } = queueFinal(world, project, "--list", list, "--any-gpu", "--as-written").report;
  const rental = rentalOf(world, added);
  assert.ok(!rental?.fallback_gpus?.some(({ gpu_type }) => gpu_type === "NVIDIA GeForce RTX 5090"));
  assert.equal(rental?.seconds_per_job, 193);
});

test("a named GPU over the highest price is refused before it is queued", async (t) => {
  const { world, project } = await previewed(t);
  pick(world, "lamp");
  const commit = "a".repeat(40);
  const queue = ["final", "queue", "--project", project, "--revision", commit];
  const done = cli(world, ...queue, "--gpu", A40, "--max-price", "0.5");
  assert.equal(done.code, 1);
  assert.match(done.stderr, /0\.59/);
});
