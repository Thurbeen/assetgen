import assert from "node:assert/strict";
import fs, { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { before, describe, mock, test } from "node:test";
import { clipFactsOf } from "../../core/src/model-clips.ts";
import { sha256Of } from "../../core/src/references/library.ts";
import type { Scope } from "../src/api.ts";
import { type AssetLine, assetLine } from "../src/asset-line.ts";
import { assetLineText } from "../src/asset-line-text.ts";
import {
  addTriedAsset,
  AFTER_THE_TRIES,
  CLIPLESS,
  FIRST_TRY,
  NOT_HERE,
  storeOfClips,
  THREE_CLIPS,
  TRIED,
  TWO_AGAIN,
  TWO_CLIPS,
  TWO_TRIES,
} from "./version-store.ts";

const WITHOUT_ITS_KEYS = 40;
const WALK = { name: "walk", seconds: 1 };
const LONGER_WALK = { name: "walk", seconds: 1.5 };
const IDLE = { name: "idle", seconds: 2 };
const WAVE = { name: "wave", seconds: 0.5 };

describe("the clips of the models in the line of versions", () => {
  let line: AssetLine;
  let store: string;
  let scope: Scope;
  let modelsOpened: number[];

  const modelsOpenedBy = (work: () => void): number => {
    const openFile = fs.openSync;
    let opened = 0;
    mock.method(fs, "openSync", (...args: Parameters<typeof openFile>) => {
      if (String(args[0]).endsWith(".glb")) opened += 1;
      return openFile(...args);
    });
    syncBuiltinESMExports();
    try {
      work();
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    return opened;
  };
  const entry = (version: number) => line.versions.find((each) => each.version === version) ?? assert.fail();
  const clipsIn = (version: number) => entry(version).results.at(-1)?.tries[0]?.clips;

  before(async () => {
    const { world } = await storeOfClips();
    store = world.store;
    await addTriedAsset(world);
    const config = { id: "demo", name: "Demo", store };
    scope = { dashboard: { projects: [config] }, config, env: {} } as unknown as Scope;
    const readLine = () => {
      line = assetLine(scope, "lantern");
    };
    modelsOpened = [modelsOpenedBy(readLine), modelsOpenedBy(readLine)];
  });

  test("each model lists its clips with their lengths, and a picture lists none", () => {
    assert.deepEqual(clipsIn(TWO_CLIPS), [WALK, IDLE]);
    assert.deepEqual(clipsIn(THREE_CLIPS), [LONGER_WALK, IDLE, WAVE]);
    assert.deepEqual(clipsIn(CLIPLESS), []);
    assert.equal(clipsIn(NOT_HERE), null);
    assert.equal(clipsIn(1), undefined);
  });

  test("each version says what moved since the model before it", () => {
    assert.deepEqual(entry(THREE_CLIPS).moved, [
      {
        path: `lantern/move/r${THREE_CLIPS}/model.glb`,
        since: TWO_CLIPS,
        tried: null,
        not_read: [],
        added: [WAVE],
        replaced: [{ name: "walk", old: 1, new: 1.5 }],
        same: [IDLE],
        removed: [],
      },
    ]);
    assert.deepEqual(entry(TWO_AGAIN).moved[0]?.removed, [WAVE]);
    assert.deepEqual(entry(TWO_CLIPS).moved[0]?.added, [WALK, IDLE]);
    assert.deepEqual(entry(NOT_HERE).moved[0]?.not_read, [{ version: NOT_HERE, missing: true }]);
    assert.equal(entry(CLIPLESS).moved[0]?.since, null);
    assert.deepEqual(entry(1).moved, []);
  });

  test("a second read of the line opens no model file", () => {
    const [first, second] = modelsOpened;
    assert.ok(first && first > 0);
    assert.equal(second, 0);
  });

  test("a model that cannot be read says so, is asked for again, and hides no other version", () => {
    const model = join(store, "lantern", "move", `r${TWO_AGAIN}`, "model.glb");
    const whole = readFileSync(model);
    const manifest = join(store, "lantern", "manifest.json");
    const kept = readFileSync(manifest, "utf8");
    const other = kept.replace(
      `r${TWO_AGAIN}/model.glb":"${sha256Of(whole)}`,
      `r${TWO_AGAIN}/model.glb":"${"f".repeat(64)}`,
    );
    writeFileSync(manifest, other);
    writeFileSync(model, whole.subarray(0, WITHOUT_ITS_KEYS + whole.readUInt32LE(12)));
    try {
      const readOnce = modelsOpenedBy(() => clipFactsOf(model));
      assert.equal(
        modelsOpenedBy(() => assetLine(scope, "lantern")),
        readOnce,
        "one request reads it once",
      );
      const { versions } = assetLine(scope, "lantern");
      assert.equal(versions.length, line.versions.length);
      assert.deepEqual(versions[TWO_AGAIN - 1]?.moved[0]?.not_read, [{ version: TWO_AGAIN, missing: false }]);
      writeFileSync(model, whole);
      assert.deepEqual(assetLine(scope, "lantern").versions[TWO_AGAIN - 1]?.moved[0]?.not_read, []);
    } finally {
      writeFileSync(model, whole);
      writeFileSync(manifest, kept);
    }
  });

  test("it says what moved for each try, and compares with one whose file is here", () => {
    const movedIn = (version: number) =>
      assetLine(scope, TRIED).versions.find((each) => each.version === version)?.moved ?? assert.fail();
    const told = () => movedIn(TWO_TRIES).map(({ tried, added, not_read }) => [tried, added, not_read]);
    assert.deepEqual(told(), [
      ["seed 2", [WAVE], []],
      ["seed 3", [], []],
    ]);
    const text = assetLineText({ ...assetLine(scope, TRIED), sheet: "" });
    assert.match(text, /moved: seed 2: added: wave 0\.5 s; same: .*\n +moved: seed 3: same: walk 1\.0 s, idle 2\.0 s/);
    const model = join(store, FIRST_TRY);
    const whole = readFileSync(model);
    rmSync(model);
    try {
      assert.deepEqual(told(), [
        ["seed 2", [], [{ version: TWO_TRIES, missing: true }]],
        ["seed 3", [], []],
      ]);
      assert.deepEqual(movedIn(AFTER_THE_TRIES)[0]?.not_read, []);
    } finally {
      writeFileSync(model, whole);
    }
  });

  test("a model file that was another one for a while is read again", () => {
    const model = join(store, "lantern", "move", `r${THREE_CLIPS}`, "model.glb");
    const whole = readFileSync(model);
    const clips = () => assetLine(scope, "lantern").versions[THREE_CLIPS - 1]?.results.at(-1)?.tries[0]?.clips;
    copyFileSync(join(store, "lantern", "move", `r${CLIPLESS}`, "model.glb"), model);
    try {
      assert.deepEqual(clips(), []);
    } finally {
      writeFileSync(model, whole);
    }
    assert.deepEqual(clips(), [LONGER_WALK, IDLE, WAVE]);
  });

  test("the text of the line says the same", () => {
    const text = assetLineText({ ...line, sheet: "sheet.png" });
    for (const said of [
      "moved: added: wave 0.5 s; replaced: walk 1.0 s → 1.5 s; same: idle 2.0 s",
      "moved: replaced: walk 1.5 s → 1.0 s; same: idle 2.0 s; removed: wave 0.5 s",
      "moved: no clips",
      "moved: clips not read: file not on this computer",
      "clips: walk 1.0 s, idle 2.0 s",
    ])
      assert.ok(text.includes(said), `${said}\n\n${text}`);
  });
});
