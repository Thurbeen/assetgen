import { shownNow } from "./command-support.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { promisify } from "node:util";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, readManifestJson, stage } from "../../core/test/runner/support.ts";
import { answer, fileOf, projectWithRules, refusal, type Side } from "./command-support.ts";
import { CHAT, documentOf, drawn, keep, lineOf, modelled, rowOf } from "./asset-current-support.ts";
import { made, regenerate } from "./regenerate-support.ts";

const LAUNCH = join(import.meta.dirname, "..", "src", "launch.mjs");
const COPIES =
  'const fs = require("node:fs"); fs.cpSync(process.argv[1], process.argv[2] + "/copied", { recursive: true });';

type Ran = { round: string; stage: string };

describe("a new step starts from the version a person keeps", () => {
  let at: Side;
  let pictureOfVersion1: string;
  let pictureOfVersion2: string;
  const roundOf = (round: string) => {
    const found = readManifestJson(at.world, "lantern").rounds[round];
    assert.ok(found, `lantern has no round ${round}`);
    return found;
  };
  const inputsOf = ({ round, stage: name }: Ran) => Object.values(roundOf(round).stages[name]?.inputs ?? {});

  before(() => {
    at = projectWithRules();
    const spec = batch(
      at.world,
      "props-1",
      [{ id: "lantern", kind: "crate", params: {} }],
      [stage("picture", { params: drawn })],
    );
    answer(at, "batch", "add", fileOf("one.json", spec));
    answer(at, "batch", "run", "props-1");
    regenerate(at, "lantern", "--comment", "second", "--new-seed");
    [pictureOfVersion1 = "", pictureOfVersion2 = ""] = Object.values(readManifestJson(at.world, "lantern").rounds).map(
      ({ stages }) => Object.values(stages.picture?.outputs ?? {})[0] as string,
    );
    assert.notEqual(pictureOfVersion1, pictureOfVersion2);
    keep(at, 1);
  });

  test("a step of one's own takes its input from it", () => {
    const command = [process.execPath, "-e", COPIES, "{in}", "{out}"];
    const flags = ["--tool", "copy@1.0.0", "--from", "picture"];
    const ran = answer<Ran>(at, "step", "run", "lantern", "Copy it", ...flags, "--", ...command);
    assert.deepEqual(inputsOf(ran), [pictureOfVersion1]);
  });

  test("a model made elsewhere is linked to its picture", async () => {
    const folder = scratchFolder();
    const model = await writeGlb(folder, "lantern", [cube()]);
    const still = writePng(folder, "still", 48, 48, (x, y) => [x * 4, 90, y * 4, 255]);
    const added = answer<Ran>(at, "asset", "add-model", "lantern", model, "--still", still);
    assert.ok(inputsOf(added).includes(pictureOfVersion1));
    assert.equal(inputsOf(added).includes(pictureOfVersion2), false);
  });
});

test("a version whose picture was sent back in its own batch is still shown, and a rerun says what to do instead", () => {
  const at = made(
    ["lantern"],
    [stage("picture", { params: drawn }), stage("shape", { needs: ["picture"], params: modelled, placement: "cpu" })],
  );
  const shown = shownNow(at, "lantern", "picture");
  answer(at, "review", "redo", "lantern", "r1", "picture", ...shown, "--comment", "the handle is too thick");
  answer(at, "batch", "run", "props-1");
  assert.deepEqual(
    lineOf(at).versions.map(({ version }) => version),
    [1, 2],
  );
  keep(at, 1);
  const { picture, model } = rowOf(at);
  assert.match(picture ?? "", /\/picture\/r1\/concept\.png$/);
  assert.match(model ?? "", /\/shape\/r1\/model\.glb$/);
  assert.match(
    refusal(at, "batch", "rerun", "lantern", "shape", "--set", "seed=9").error,
    /thurcast asset regenerate lantern --comment TEXT --from shape, or from the earlier step that was sent back$/,
  );
  const advised = ["--comment", "a thinner handle", "--from", "picture", "--new-seed", "--dry-run"];
  assert.equal(regenerate(at, "lantern", ...advised).assets[0]?.from_version, 1);
});

test("choices made at the same moment are all kept", async () => {
  const assets = ["lantern", "anvil", "oil-lamp", "kettle"];
  const at = made(assets, [stage("picture", { params: drawn })]);
  const run = promisify(execFile);
  await Promise.all(
    assets.map((asset) =>
      run(process.execPath, [LAUNCH, "--config", at.config, "--json", "asset", "current", asset, "1", ...CHAT], {
        env: at.world.env,
      }),
    ),
  );
  assert.deepEqual(Object.keys(documentOf(at).assets).sort(), [...assets].sort());
});
