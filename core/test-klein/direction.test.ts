import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { briefOf, pickDesign } from "../src/gate-1.ts";
import { createAsset } from "../src/references/create.ts";
import { decideDirection, proposeDirection } from "../src/references/direction.ts";
import { addReference, removeReference } from "../src/references/library.ts";
import { SETTINGS_FILE } from "../src/rental/settings.ts";
import { readQueue, writeEntry } from "../src/runner/queue.ts";
import { recordReview } from "../src/runner/reviews.ts";
import { animatedGif, flatPng } from "../test/references/pictures.ts";
import { readManifestJson, type World } from "../test/runner/support.ts";
import { world as emptyWorld, PROFILE, run, type StandInWorker } from "./support.ts";

const RULES = { style: "Soft painted clay", palette: [{ name: "teal", hex: "#1fb5a8" }], do: [], dont: ["no text"] };
const KETTLE = { id: "kettle", kind: "hero", prompt: "A round kettle", designs: 1 };

function sentTo(world: World, worker: StandInWorker, name: string) {
  const entry = readQueue(world.store).find(({ batch }) => batch.name === name);
  assert.ok(entry, `${name} is queued`);
  const [klein] = Object.values(entry.batch.workers);
  assert.ok(klein?.transport.kind === "http");
  klein.transport.url = worker.url;
  writeEntry(world.store, entry);
}

async function directed() {
  const { world, worker } = await emptyWorld();
  const { store } = world;
  const ready = { state: "ready", pinned: true, by: "a person" } as const;
  const still = await addReference(store, { ...ready, bytes: await flatPng("#d9541e"), title: "Clay pot" });
  const gif = await addReference(store, { ...ready, bytes: await animatedGif(["#102030", "#e0c040"]), title: "Spin" });
  const { version } = await proposeDirection(store, RULES, "an agent");
  await decideDirection(store, version, "confirmed", "a person");
  return { world, worker, still, gif };
}

const previewOf = (world: World, round = "r1") => {
  const record = readManifestJson(world, "kettle").rounds[round]?.stages.preview;
  assert.ok(record, `kettle has a preview in ${round}`);
  return record;
};

test("a new asset is drawn from the confirmed direction: real reference images, the prompt and the record name them", async () => {
  const { world, worker, still, gif } = await directed();
  const created = await createAsset(world.store, PROFILE, KETTLE);
  assert.deepEqual([created.direction, created.entries, created.missing], [1, [still.id, gif.id], []]);
  sentTo(world, worker, created.batch);
  assert.deepEqual((await run(world)).failed, []);

  const { inputs, params } = previewOf(world);
  assert.deepEqual(inputs, {
    [`references/${still.id}-1.png`]: still.picture?.stills[0]?.sha256,
    [`references/${gif.id}-1.png`]: gif.picture?.stills[0]?.sha256,
    [`references/${gif.id}-2.png`]: gif.picture?.stills[1]?.sha256,
  });
  const [draw] = params.draws as { prompt: string; references: string[] }[];
  assert.deepEqual([...(draw?.references ?? [])].sort(), Object.keys(inputs).sort());
  assert.equal(briefOf(world.store, { asset: "kettle", stage: "preview", round: "r1" })?.direction, 1);
  assert.ok(!("direction" in params), "a worker built before directions refuses a param it does not know");
  assert.match(draw?.prompt ?? "", /^A round kettle\..*Soft painted clay\. Palette: teal #1fb5a8\. Never: no text\./);
  assert.match(draw?.prompt ?? "", /style samples, not the subject.*Draw none of the objects/);
  assert.doesNotMatch(draw?.prompt ?? "", /plain test style/, "the direction replaces the project's style text");
});

test("an asset keeps its references: a redo still draws after the library entry is gone", async () => {
  const { world, worker, still } = await directed();
  const { batch } = await createAsset(world.store, PROFILE, { ...KETTLE, entries: [still.id] });
  sentTo(world, worker, batch);
  assert.deepEqual((await run(world)).failed, []);
  await removeReference(world.store, still.id);
  recordReview(world.store, {
    asset: "kettle",
    round: "r1",
    stage: "preview",
    decision: "redo",
    comment: "rounder",
    by: "owner",
  });
  assert.deepEqual((await run(world)).failed, []);
  assert.deepEqual(previewOf(world, "r1-2").inputs, previewOf(world).inputs);
  assert.equal(briefOf(world.store, { asset: "kettle", stage: "preview", round: "r1-2" })?.direction, 1);
  assert.equal(briefOf(world.store, { asset: "kettle", stage: "retouch", round: "r1" }), undefined);
});

test("the picked design goes on with the style and the version of the direction it was drawn with", async () => {
  const { world, worker } = await directed();
  const { batch } = await createAsset(world.store, PROFILE, KETTLE);
  sentTo(world, worker, batch);
  await run(world);
  mkdirSync(join(world.store, "_pipeline"), { recursive: true });
  writeFileSync(
    join(world.store, SETTINGS_FILE),
    JSON.stringify({ version: 2, rentals: { enabled: true, ceiling: 5 } }),
  );
  const { version } = await proposeDirection(world.store, { ...RULES, style: "Cold steel" }, "a person");
  await decideDirection(world.store, version, "confirmed", "a person");
  const rental = {
    image: "example/klein:1",
    gpu_type: "Example GPU",
    port: 8188,
    startup_seconds: 60,
    seconds_per_job: 30,
  };
  const picked = pickDesign(world.store, {
    asset: "kettle",
    round: "r1",
    design: 1,
    by: "owner",
    profile: PROFILE,
    batchA: { name: "a1", project: "Fixture", rental },
  });
  const concept = picked.queued?.batch.assets[0]?.params.concept as { draws: { prompt: string }[] };
  assert.equal(briefOf(world.store, { asset: "kettle", stage: "preview", round: "r1" })?.direction, 1);
  assert.match(concept.draws[0]?.prompt ?? "", /Soft painted clay/);
  assert.doesNotMatch(concept.draws[0]?.prompt ?? "", /Cold steel/);
});

test("with an empty library an asset is still created, with the project's own style, and says what is missing", async () => {
  const { world, worker } = await emptyWorld();
  const created = await createAsset(world.store, PROFILE, KETTLE);
  assert.equal(created.direction, null);
  assert.deepEqual(created.missing, [
    "no idea yet",
    "no artistic direction is confirmed: the project's own style text is used",
  ]);
  sentTo(world, worker, created.batch);
  assert.deepEqual((await run(world)).failed, []);
  const { inputs, params } = previewOf(world);
  assert.deepEqual(inputs, {});
  assert.match((params.draws as { prompt: string }[])[0]?.prompt ?? "", /plain test style/);
  assert.ok(existsSync(join(world.store, "kettle", "preview", "r1", "design-1.png")));
});

test("an image of a round that also looks like a redo of another is traced to its own batch", async () => {
  const { world } = await directed();
  await createAsset(world.store, PROFILE, KETTLE);
  const [first] = readQueue(world.store);
  assert.ok(first);
  const [asset] = first.batch.assets;
  assert.ok(asset?.brief);
  writeEntry(world.store, {
    ...first,
    batch: {
      ...first.batch,
      name: "previews-kettle-b",
      round: "r1-b",
      assets: [{ ...asset, brief: { ...asset.brief, direction: 2 } }],
    },
  });
  assert.equal(briefOf(world.store, { asset: "kettle", stage: "preview", round: "r1-b" })?.direction, 2);
  assert.equal(briefOf(world.store, { asset: "kettle", stage: "preview", round: "r1" })?.direction, 1);
});
