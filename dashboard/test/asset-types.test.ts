import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { lock, runnerLockName } from "../../core/src/runner/lock.ts";
import { batch, readManifestJson, stage } from "../../core/test/runner/support.ts";
import {
  answer,
  fileOf,
  lines,
  projectWithRules,
  refusal,
  type Side,
  snapshot,
  thurcast,
  shownNow,
} from "./command-support.ts";

type Listed = {
  assets: {
    asset: string;
    kind: string;
    types: string[];
    state: string;
    model?: string;
    picture?: string;
    still?: string;
    made_from?: string;
  }[];
};
type Added = {
  asset: string;
  batch: string;
  round: string;
  stage: string;
  state: string;
  has_picture: boolean;
  next: string;
};
type Inbox = {
  assets: Record<"2d" | "3d", number>;
  waiting: { asset?: string; stage?: string; next: string }[];
};

const DRAWN = "clay-lantern";
const MODELLED = "oak-crate";
const KIND = "crate";

const listed = (at: Side, ...args: string[]) => answer<Listed>(at, "asset", "list", ...args).assets;
const names = (assets: Listed["assets"]) => assets.map(({ asset }) => asset).sort();

describe("2D and 3D results, told apart from the files each stage made", () => {
  let at: Side;
  let outside: string;
  let model: string;
  let still: string;
  let picture: string;

  const add = (asset: string, ...more: string[]) => ["asset", "add-model", asset, model, "--still", still, ...more];

  before(async () => {
    at = projectWithRules();
    outside = scratchFolder();
    model = await writeGlb(outside, "crate", [cube()]);
    still = writePng(outside, "render", 48, 48, (x, y) => [x * 4, 90, y * 4, 255]);
    picture = writePng(outside, "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const concept = { concept: { copies: { "concept.png": picture } } };
    const assets = [DRAWN, MODELLED].map((id) => ({ id, kind: KIND, params: concept }));
    const spec = batch(at.world, "props-1", assets, [stage("concept")]);
    answer(at, "batch", "add", fileOf("batch.json", spec));
    answer(at, "batch", "run", "props-1");
  });

  test("before any model, every asset is 2D and none is 3D", () => {
    assert.deepEqual(names(listed(at)), [DRAWN, MODELLED]);
    assert.deepEqual(names(listed(at, "--type", "2d")), [DRAWN, MODELLED]);
    assert.deepEqual(listed(at, "--type", "3d"), []);
    assert.match(lines(at, "asset", "list", "--type", "3d"), /no 3D model yet.*asset add-model/is);
    assert.deepEqual(answer<Inbox>(at, "status").assets, { "2d": 2, "3d": 0 });
  });

  test("a finished model made elsewhere becomes a 3D result to review, and its source is left as it was", () => {
    const before = snapshot(outside);
    const added = answer<Added>(at, ...add(MODELLED));
    assert.deepEqual(snapshot(outside), before, "the source files are only read");
    assert.equal(added.asset, MODELLED);
    assert.equal(added.state, "waiting for you");

    const [found] = listed(at, "--type", "3d");
    assert.equal(found?.asset, MODELLED);
    assert.deepEqual(found?.types, ["2d", "3d"], "the asset keeps its picture and has its model");
    assert.deepEqual(readFileSync(found?.model ?? ""), readFileSync(model), "the model is the same bytes");
    assert.deepEqual(readFileSync(found?.still ?? ""), readFileSync(still));
    assert.deepEqual(names(listed(at, "--type", "2d")), [DRAWN, MODELLED]);

    const status = answer<Inbox>(at, "status");
    assert.deepEqual(status.assets, { "2d": 2, "3d": 1 });
    assert.equal(status.waiting.find(({ asset }) => asset === MODELLED)?.next, added.next);
    assert.match(lines(at, "status"), /assets\s+2 in 2D, 1 in 3D/);
    assert.equal(thurcast(at, "store", "verify").code, 0);
  });

  test("an added model is recorded as made outside, with what the person said and nothing else about its making", () => {
    type Shown = { runs: { batch: string; steps: { run?: { origin?: object; model?: object } }[] }[] };
    const runOf = (asset: string, batch: string) =>
      answer<Shown>(at, "run", "show", asset).runs.find((run) => run.batch === batch)?.steps[0]?.run;
    const plain = answer<Added>(at, ...add("glass-teapot", "--kind", KIND));
    assert.deepEqual(runOf("glass-teapot", plain.batch)?.origin, { made: "outside" });
    assert.match(
      lines(at, "run", "show", "glass-teapot"),
      /made outside Thurcast, what made it not recorded \(licence not recorded\)/,
    );

    const said = ["--made-with", "a sculpting program", "--licence", "CC0-1.0"];
    const told = answer<Added>(at, ...add("iron-anvil", "--kind", KIND, ...said));
    const run = runOf("iron-anvil", told.batch);
    assert.deepEqual(run?.origin, { made: "outside", with: "a sculpting program", licence: "CC0-1.0" });
    assert.equal(run?.model, undefined);
    assert.match(
      lines(at, "run", "show", "iron-anvil"),
      /made outside Thurcast, with a sculpting program \(CC0-1\.0\)/,
    );
    assert.match(refusal(at, "asset", "list", "--licence", "MIT").error, /--licence/);
    for (const { asset, batch: name } of [plain, told]) assert.ok(runOf(asset, name));
  });

  test("the model keeps the picture it was made from", () => {
    type Runs = { runs: { batch: string; steps: { inputs: { name: string; file?: string }[] }[] }[] };
    const { runs } = answer<Runs>(at, "run", "show", MODELLED);
    const inputs = runs.flatMap((run) => run.steps.flatMap((step) => step.inputs));
    const source = inputs.find(({ name }) => name.startsWith("picture"));
    const own = listed(at).find(({ asset }) => asset === MODELLED)?.picture;
    assert.deepEqual(readFileSync(source?.file ?? ""), readFileSync(own ?? ""));
    const madeFrom = listed(at).find(({ asset }) => asset === MODELLED)?.made_from;
    assert.deepEqual(readFileSync(madeFrom ?? ""), readFileSync(own ?? ""), "the picture, not the render");
  });

  test("an asset that is not in the store needs its kind, and is then 3D only", () => {
    assert.match(refusal(at, ...add("tin-robot", "--picture", picture)).error, /--kind/);
    assert.match(refusal(at, ...add("tin-robot", "--kind", "no-such-kind", "--picture", picture)).error, /kind/);
    const added = answer<Added>(at, ...add("tin-robot", "--kind", KIND));
    assert.equal(added.has_picture, false, "the answer says that no picture is linked");
    assert.equal(listed(at, "--type", "3d").find(({ asset }) => asset === "tin-robot")?.picture, undefined);
    assert.deepEqual(listed(at).find(({ asset }) => asset === "tin-robot")?.types, ["3d"]);
  });

  test("the kind filters both sides", () => {
    assert.equal(listed(at, "--kind", KIND).length, 5);
    assert.deepEqual(listed(at, "--kind", "hero"), []);
    assert.equal(refusal(at, "asset", "list", "--type", "4d").code, 2);
  });

  test("a file that is not a model the viewer opens is refused, and nothing is queued", () => {
    const queued = () => answer<{ batches: unknown[] }>(at, "batch", "list").batches.length;
    const count = queued();
    const text = join(outside, "not-a-model.glb");
    writeFileSync(text, "a glb in name only");
    const refused = refusal(at, "asset", "add-model", DRAWN, text, "--still", still);
    assert.match(refused.error, /not-a-model\.glb.*not a \.glb/i);
    assert.match(refusal(at, "asset", "add-model", DRAWN, model, "--still", text).error, /PNG, JPEG or WebP/);
    assert.match(refusal(at, "asset", "add-model", DRAWN, model).error, /--still/);
    assert.equal(queued(), count);
  });

  test("a redo asks for a new file, because no stage here can make the model again", () => {
    const added = answer<Added>(at, ...add(DRAWN));
    answer(
      at,
      "review",
      "redo",
      DRAWN,
      added.round,
      added.stage,
      ...shownNow(at, DRAWN, added.stage),
      "--comment",
      "a thicker handle",
    );
    const again = thurcast(at, "batch", "run", added.batch, "--json");
    assert.equal(again.code, 1);
    assert.match(again.stdout, /made outside.*asset add-model/i);
  });

  test("a bad asset name is refused in words", () => {
    assert.match(refusal(at, ...add("../escape", "--kind", KIND)).error, /escape is not an asset name/);
  });

  test("a store the runner does not own is left as it was", () => {
    const other = projectWithRules();
    rmSync(join(other.world.store, "_pipeline", "store.json"));
    const before = snapshot(other.world.store);
    refusal(other, ...add("tin-robot", "--kind", KIND));
    assert.deepEqual(snapshot(other.world.store), before);
  });

  test("an asset with drawn views and no run is listed and counted too, as the page does", () => {
    const { "2d": before } = answer<Inbox>(at, "status").assets;
    const views = join(at.world.store, "wax-candle", "views", "r1");
    mkdirSync(views, { recursive: true });
    copyFileSync(picture, join(views, "concept.png"));
    const rounds = { r1: { stages: { views: { files: { "views/r1/concept.png": "sha-front" } } } } };
    writeFileSync(join(at.world.store, "wax-candle", "manifest.json"), JSON.stringify({ rounds }));
    const coverage = { rows: [{ id: "wax-candle", kind: KIND, status: "covered", round: "r1", present: ["front"] }] };
    writeFileSync(join(at.world.store, "_pipeline", "coverage.json"), JSON.stringify(coverage));
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    config.projects[0].progress = { coverage: "_pipeline/coverage.json" };
    writeFileSync(at.config, JSON.stringify(config));
    assert.deepEqual(listed(at).find(({ asset }) => asset === "wax-candle")?.types, ["2d"]);
    assert.equal(answer<Inbox>(at, "status").assets["2d"], before + 1);
  });

  test("while a run works on the store the model waits in the queue", async () => {
    const held = await lock(runnerLockName(at.world.store), "a test");
    try {
      const child = answer<Added>(at, ...add("paper-owl", "--kind", KIND, "--picture", picture));
      assert.equal(child.state, "queued");
      assert.match(child.next, /batch run/);
    } finally {
      await held.release();
    }
  });

  test("asking again while the first is still queued adds nothing", async () => {
    const held = await lock(runnerLockName(at.world.store), "a test");
    try {
      const again = refusal(at, ...add("paper-owl", "--kind", KIND, "--picture", picture));
      assert.match(again.error, /already/);
    } finally {
      await held.release();
    }
  });

  test("a model whose batch was stopped before it ran can be added again", async () => {
    const whileARunnerWorks = async (linked: string) => {
      const held = await lock(runnerLockName(at.world.store), "a test");
      try {
        return answer<Added>(at, ...add("wax-seal", "--kind", KIND, "--picture", linked));
      } finally {
        await held.release();
      }
    };
    const wrong = await whileARunnerWorks(still);
    answer(at, "batch", "stop", wrong.batch, "--reason", "the wrong picture");
    assert.equal((await whileARunnerWorks(picture)).state, "queued");
  });
});

describe("a model added with a cutout of the picture that waits, another file with another hash", () => {
  const LANTERN = "tin-lantern";
  const FINAL = { round: "final-1", stage: "concept" };
  let at: Side;
  const asked = () => answer<Inbox>(at, "status").waiting.map(({ stage: step }) => step);
  const drawn = (name: string, drawing: string) => {
    const params = { concept: { copies: { "concept.png": drawing } } };
    const stages = [stage("concept", { gate: "owner" })];
    const spec = batch(at.world, name, [{ id: LANTERN, kind: KIND, params }], stages, { round: name });
    answer(at, "batch", "add", fileOf(`${name}.json`, spec));
    answer(at, "batch", "run", name);
  };

  before(async () => {
    at = projectWithRules();
    const outside = scratchFolder();
    drawn(
      "final-1",
      writePng(outside, "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]),
    );
    const cutout = writePng(outside, "cutout", 48, 48, (x, y) => [x * 4, y * 4, 140, x > 24 ? 255 : 0]);
    const still = writePng(outside, "render", 48, 48, (x, y) => [x * 4, 90, y * 4, 255]);
    const model = await writeGlb(outside, "lantern", [cube()]);
    answer(at, "asset", "add-model", LANTERN, model, "--still", still, "--picture", cutout);
  });

  test("waits with that picture as one item, and its record names the picture", () => {
    assert.deepEqual(asked(), ["game"]);
    const { rounds } = readManifestJson(at.world, LANTERN);
    assert.deepEqual(
      Object.values(rounds).flatMap(({ stages }) => stages.game?.metrics?.made_from_picture ?? []),
      [FINAL],
    );
  });

  test("a picture drawn after it is a question of its own", () => {
    const later = writePng(scratchFolder(), "later", 48, 48, (x, y) => [y * 4, x * 4, 60, 255]);
    drawn("final-2", later);
    assert.deepEqual(asked().toSorted(), ["concept", "game"]);
  });
});
