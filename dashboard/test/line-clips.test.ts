import assert from "node:assert/strict";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { before, describe, mock, test } from "node:test";
import { clipFactsOf } from "../../core/src/model-clips.ts";
import { sha256Of } from "../../core/src/references/library.ts";
import type { Scope } from "../src/api.ts";
import { type AssetLine, assetLine } from "../src/asset-line.ts";
import { assetLineText } from "../src/asset-line-text.ts";
import { CLIPLESS, NOT_HERE, storeOfClips, THREE_CLIPS, TWO_AGAIN, TWO_CLIPS } from "./version-store.ts";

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
    assert.deepEqual(entry(THREE_CLIPS).moved, {
      since: TWO_CLIPS,
      not_read: [],
      added: [WAVE],
      replaced: [{ name: "walk", old: 1, new: 1.5 }],
      same: [IDLE],
      removed: [],
    });
    assert.deepEqual(entry(TWO_AGAIN).moved?.removed, [WAVE]);
    assert.deepEqual(entry(TWO_CLIPS).moved?.added, [WALK, IDLE]);
    assert.deepEqual(entry(NOT_HERE).moved?.not_read, [{ version: NOT_HERE, missing: true }]);
    assert.equal(entry(CLIPLESS).moved?.since, null);
    assert.equal(entry(1).moved, null);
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
      assert.deepEqual(versions[TWO_AGAIN - 1]?.moved?.not_read, [{ version: TWO_AGAIN, missing: false }]);
      writeFileSync(model, whole);
      assert.deepEqual(assetLine(scope, "lantern").versions[TWO_AGAIN - 1]?.moved?.not_read, []);
    } finally {
      writeFileSync(model, whole);
      writeFileSync(manifest, kept);
    }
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
