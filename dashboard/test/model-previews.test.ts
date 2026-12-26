import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { batch, stage, tempDir } from "../../core/test/runner/support.ts";
import { sha256Of } from "../../core/src/references/library.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import type { Config } from "../src/config.ts";
import { type ModelPreview, previewsInStore } from "../src/model-previews.ts";
import { answer, emptyProject, fileOf, lines, type Side, snapshot } from "./command-support.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import {
  ADDED,
  addRemadeAsset,
  BROKEN,
  DENSE,
  LOST,
  REMADE,
  RENDERED,
  SECOND,
  type StandInBlender,
  standInBlender,
  storeOfModels,
} from "./model-store.ts";

type Board = { assets: { asset: string; model?: { model: string; preview: ModelPreview } }[] };
type Inbox = { groups: { items: { asset: string; type: string; preview?: ModelPreview }[] }[] };
type Line = { versions: { results: { kind: string; tries: { small: ModelPreview | null; says?: string }[] }[] }[] };
type RemadeLine = {
  current: number | null;
  versions: { version: number; state: string; results: { kind: string; tries: { path: string }[] }[] }[];
};
type Stills = { made: string[]; had_one: number; without: { asset: string; why: string }[] };

const NOT_YET = "The picture, not the model yet";
const MODELS = 90;
const SECONDS_TO_DRAW_ONE = 2;

async function until(isDone: () => boolean | Promise<boolean>, what: string) {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) if (await isDone()) return;
  assert.fail(`waited too long for ${what}`);
}

describe("every 3D asset has a preview of its model", () => {
  let at: Side;
  let blender: StandInBlender;
  let dashboard: RunningDashboard;
  let stored: Record<string, string>;

  const get = async <Body>(path: string) => (await (await fetch(`${dashboard.base}/p/demo${path}`)).json()) as Body;
  const previewOf = async (asset: string) =>
    (await get<Board>("/api/board")).assets.find((row) => row.asset === asset)?.model?.preview as ModelPreview;
  const imageAt = async (address: string | null) => {
    const res = await fetch(`${dashboard.base}${address}`);
    return { status: res.status, tag: res.headers.get("etag"), bytes: Buffer.from(await res.arrayBuffer()) };
  };

  before(async () => {
    blender = standInBlender();
    at = await storeOfModels(blender);
    stored = snapshot(at.world.store);
    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
  });
  after(() => dashboard?.server.kill());

  test("a dense model with no still has a preview on the Assets list, and the list draws nothing", async () => {
    const preview = await previewOf(DENSE);
    assert.ok(preview?.address, "its card has an address to show");
    assert.deepEqual([preview.shows, preview.says], ["picture", NOT_YET]);
    assert.deepEqual(blender.events(), []);
  });

  test("a model that came with a still waits for the preview all models have", async () => {
    const preview = await previewOf(RENDERED);
    assert.deepEqual([preview.shows, preview.says], ["picture", NOT_YET]);
    assert.match(preview.address ?? "", /\/thumb\/anvil\/game\/[^/]+\/model\.glb\?w=160&from=/);
  });

  test("two models asked at once get their picture at once and are drawn one after the other, on the CPU at the lowest priority", async () => {
    blender.hold();
    const asked = await Promise.all([DENSE, SECOND].map(previewOf));
    const answers = await Promise.all(asked.map(({ address }) => imageAt(address)));
    const pictures = await Promise.all(
      [DENSE, SECOND].map((asset) => imageAt(`/p/demo/thumb/${asset}/concept/r1/concept.png?w=160`)),
    );
    try {
      for (const [index, { status, tag, bytes }] of answers.entries()) {
        assert.equal(status, 200);
        assert.ok(bytes.equals(pictures[index]?.bytes ?? Buffer.alloc(0)), "the picture it was made from stands in");
        assert.equal(tag, asked[index]?.tag);
      }
      await until(() => blender.events().length > 0, "the first model to be drawn");
      await imageAt(asked[0]?.address ?? null);
      assert.deepEqual(blender.events(), ["start 19 1 []"], "only one is drawn");
    } finally {
      blender.release();
    }
    await until(async () => (await previewOf(SECOND)).shows === "model", "both stills");
    assert.deepEqual(blender.events(), ["start 19 1 []", "end", "start 19 1 []", "end"]);
    const { address, says, tag } = await previewOf(DENSE);
    assert.equal(says, null);
    const made = await imageAt(address);
    assert.ok(!made.bytes.equals(pictures[0]?.bytes ?? made.bytes), "the still is not the picture");
    const again = await fetch(`${dashboard.base}${address}`, { headers: { "If-None-Match": tag ?? "" } });
    assert.equal(again.status, 304, "a still already on the page is not sent twice");
  });

  test("Review and the version line show the preview of the Assets list", async () => {
    const preview = await previewOf(DENSE);
    const items = (await get<Inbox>("/api/inbox")).groups.flatMap((group) => group.items);
    assert.deepEqual(items.find(({ asset, type }) => asset === DENSE && type === "3d")?.preview, preview);
    const { versions } = await get<Line>(`/api/asset-versions?asset=${DENSE}`);
    const model = versions[0]?.results.find(({ kind }) => kind === "model")?.tries[0];
    const { address, tag, shows } = preview;
    assert.deepEqual(model?.small, { address, tag, shows });
  });

  test("a model with no picture says so, and is drawn once its card asks", async () => {
    const preview = await previewOf(ADDED);
    assert.deepEqual(
      [preview.shows, preview.says],
      ["nothing", "No preview of the model yet, and no picture it was made from"],
    );
    const { status, bytes } = await imageAt(preview.address);
    const pixel = inflateSync(bytes.subarray(bytes.indexOf("IDAT") + 4, bytes.indexOf("IEND") - 8));
    assert.deepEqual([status, ...pixel.subarray(1)], [200, 0, 0, 0, 0], "nothing hides the placeholder");
    await until(async () => (await previewOf(ADDED)).shows === "model", "its still");
  });

  test("a model that cannot be drawn says why, and is not tried again", async () => {
    const waiting = await previewOf(BROKEN);
    const { tag } = await imageAt(waiting.address);
    assert.equal(tag, waiting.tag);
    const again = await fetch(`${dashboard.base}${waiting.address}`, { headers: { "If-None-Match": tag ?? "" } });
    assert.equal(again.status, 304, "a picture sent as it is is not sent twice");
    await until(async () => (await previewOf(BROKEN)).says !== NOT_YET, "the reason");
    const { shows, address, says, tag: tagOfPicture } = await previewOf(BROKEN);
    assert.equal(shows, "picture");
    assert.equal((await imageAt(address)).tag, tagOfPicture);
    assert.equal(says, "The picture, not the model: Blender could not draw the model: the file holds no mesh");
    const drawn = blender.events().length;
    await imageAt(address);
    await imageAt(`/p/demo/thumb/${BROKEN}/dense/r1/mesh.glb?w=160`);
    await sleep(500);
    assert.equal(blender.events().length, drawn);
  });

  test("a model whose file is missing says so", async () => {
    const { says } = await previewOf(LOST);
    assert.equal(says, "The picture, not the model: the model file is not on this computer");
  });

  test("an address outside the store, or of no recorded model, is not served", async () => {
    for (const path of ["..%2F..%2Fsecret.glb", `${DENSE}%2F..%2F..%2Fx.glb`, `${DENSE}/dense/r1/other.glb`])
      assert.equal((await imageAt(`/p/demo/thumb/${path}?w=160`)).status, 404, path);
  });

  test("the store is left as it was", () => {
    assert.deepEqual(snapshot(at.world.store), stored);
  });

  test("the command makes the stills ahead, and tries a failed one again only when told", () => {
    at.world.env.XDG_CACHE_HOME = tempDir("other-cache");
    const first = answer<Stills>(at, "asset", "stills");
    assert.deepEqual(first.made.sort(), [DENSE, SECOND, ADDED, RENDERED].sort());
    assert.equal(first.had_one, 0);
    assert.deepEqual(first.without.map(({ asset }) => asset).sort(), [BROKEN, LOST]);
    const drawn = blender.events().length;
    assert.match(lines(at, "asset", "stills"), /^0 made, 4 had one, 2 without$/m);
    assert.equal(blender.events().length, drawn);
    answer(at, "asset", "stills", BROKEN, "--again");
    assert.equal(blender.events().length, drawn + 2);
    assert.deepEqual(snapshot(at.world.store), stored);
  });
});

test("a glowing model whose still is of the earlier look is drawn again, and no other", async () => {
  const blender = standInBlender();
  const at = emptyProject();
  const cache = tempDir("earlier-stills");
  Object.assign(at.world.env, blender.env, { XDG_CACHE_HOME: cache });
  const folder = scratchFolder();
  const png = readFileSync(writePng(folder, "texture", 8, 8, () => [90, 90, 90, 255]));
  const stills = join(cache, "thurcast", "model-stills");
  mkdirSync(stills, { recursive: true });
  const textured = async (id: string, textures: object) => {
    const mesh = await writeGlb(folder, id, [{ ...cube(), baseColourPng: png, ...textures }]);
    return { id, kind: "prop", params: { dense: { copies: { "mesh.glb": mesh } } } };
  };
  const assets = [await textured(RENDERED, {}), await textured(DENSE, { glowPng: png })];
  answer(at, "batch", "add", fileOf("batch.json", batch(at.world, "dense-1", assets, [stage("dense")])));
  answer(at, "batch", "run", "dense-1");
  for (const { id } of assets) {
    const stored = readFileSync(join(at.world.store, id, "dense", "r1", "mesh.glb"));
    writeFileSync(join(stills, `${sha256Of(stored)}.look-2.png`), png);
  }
  const { server, base } = await startDashboard(["--config", at.config], { env: at.world.env });
  const previewOf = async (asset: string) => {
    const board = (await (await fetch(`${base}/p/demo/api/board`)).json()) as Board;
    return board.assets.find((row) => row.asset === asset)?.model?.preview as ModelPreview;
  };
  try {
    assert.match((await previewOf(RENDERED)).address ?? "", /-look-2$/);
    const outdated = await previewOf(DENSE);
    assert.equal(outdated.shows, "nothing");
    assert.deepEqual(blender.events(), [], "the list draws nothing");
    await (await fetch(`${base}${outdated.address}`)).arrayBuffer();
    await until(async () => (await previewOf(DENSE)).shows === "model", "the new still");
    assert.match((await previewOf(DENSE)).address ?? "", /-look-2-glow$/);
    assert.equal(blender.events().filter((event) => event.startsWith("start")).length, 1);
  } finally {
    server.kill();
  }
});

test("the card shows the model of the current version, not an older finished one or a newer failed one", async () => {
  const at = emptyProject();
  Object.assign(at.world.env, standInBlender().env);
  const { older, newer } = await addRemadeAsset(at);
  const { server, base } = await startDashboard(["--config", at.config], { env: at.world.env });
  const get = async <Body>(path: string) => (await (await fetch(`${base}/p/demo${path}`)).json()) as Body;
  try {
    const { current, versions } = await get<RemadeLine>(`/api/asset-versions?asset=${REMADE}`);
    const modelsOf = (version: number | null) =>
      versions
        .filter((entry) => entry.version === version)
        .flatMap(({ results }) => results.filter(({ kind }) => kind === "model"))
        .flatMap(({ tries }) => tries.map(({ path }) => path));
    assert.equal(versions.at(-1)?.state, "failed");
    assert.ok(versions.some(({ version }) => modelsOf(version).includes(older)));
    const withModel = versions.findLast(({ version }) => modelsOf(version).length > 0)?.version ?? null;
    assert.deepEqual(modelsOf(withModel), [newer]);
    assert.ok((current ?? 0) >= (withModel ?? 0));
    const row = (await get<Board>("/api/board")).assets.find(({ asset }) => asset === REMADE);
    assert.equal(row?.model?.model, newer);
    assert.ok(row?.model?.preview.address?.includes("/dense/remade-2/mesh.glb"));
    const items = (await get<Inbox>("/api/inbox")).groups.flatMap((group) => group.items);
    assert.deepEqual(items.find(({ asset, type }) => asset === REMADE && type === "3d")?.preview, row?.model?.preview);
  } finally {
    server.kill();
  }
});

test(`a list of ${MODELS} models with no still answers without drawing one`, async () => {
  const blender = standInBlender(SECONDS_TO_DRAW_ONE);
  const at = emptyProject();
  Object.assign(at.world.env, blender.env);
  const copies = { "mesh.glb": await writeGlb(scratchFolder(), "model", [cube()]) };
  const names = Array.from({ length: MODELS }, (_, index) => `lantern-${index + 1}`);
  const spec = batch(at.world, "dense-1", names, [stage("dense", { params: { copies } })]);
  answer(at, "batch", "add", fileOf("batch.json", spec));
  answer(at, "batch", "run", "dense-1");
  const { server, base } = await startDashboard(["--config", at.config], { env: at.world.env });
  try {
    const started = performance.now();
    const { assets } = (await (await fetch(`${base}/p/demo/api/board`)).json()) as Board;
    const seconds = (performance.now() - started) / 1000;
    assert.equal(assets.filter(({ model }) => model?.preview.says).length, MODELS);
    assert.ok(seconds < MODELS * SECONDS_TO_DRAW_ONE * 0.1, `the list took ${seconds.toFixed(1)} s`);
    await sleep(500);
    assert.deepEqual(blender.events(), []);
  } finally {
    server.kill();
  }
});

describe("a model in a store of version 1 records", () => {
  const { THURCAST_BLENDER } = standInBlender().env;
  before(() => {
    process.env.THURCAST_BLENDER = THURCAST_BLENDER;
  });
  const SHA = "c".repeat(64);
  const stageOf = (files: string[]) => ({
    status: "done",
    prompt: "a made-up prop",
    seed: 1,
    model: "fixture-model",
    model_revision: null,
    params: {},
    metrics: {},
    assetgen_commit: null,
    files: Object.fromEntries(files.map((file) => [file, SHA])),
  });
  const previewOf = (asset: string, game: string[]) => {
    const store = tempDir("version-1");
    const files = { concept: [`concept/first/concept.png`], game: game.map((name) => `game/first/${name}`) };
    const picture = readFileSync(writePng(scratchFolder(), "picture", 8, 8, () => [9, 9, 200, 255]));
    for (const file of Object.values(files).flat()) {
      mkdirSync(dirname(join(store, asset, file)), { recursive: true });
      writeFileSync(join(store, asset, file), picture);
    }
    const stages = Object.fromEntries(Object.entries(files).map(([stage, made]) => [stage, stageOf(made)]));
    const rounds = { first: { label: "first", user_prompt: "", profile: "generic", stages } };
    writeFileSync(
      join(store, asset, "manifest.json"),
      JSON.stringify({ project: "Fixture", id: asset, kind: "prop", rounds }),
    );
    return previewsInStore({ id: "demo", name: "Demo", store } as Config, [])(`${asset}/game/first/mesh.glb`);
  };

  test("waits for the preview all models have when a render was recorded with it", () => {
    const { shows, address, says } = previewOf("lantern", ["mesh.glb", "preview_front.png"]);
    assert.deepEqual([shows, says], ["picture", NOT_YET]);
    assert.match(address ?? "", /from=lantern%2Fconcept%2Ffirst%2Fconcept\.png$/);
  });

  test("shows the picture of its round while it has no render", () => {
    const { shows, address } = previewOf("anvil", ["mesh.glb"]);
    assert.equal(shows, "picture");
    assert.match(address ?? "", /from=anvil%2Fconcept%2Ffirst%2Fconcept\.png$/);
  });
});
