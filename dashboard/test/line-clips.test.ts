import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { before, describe, mock, test } from "node:test";
import type { Scope } from "../src/api.ts";
import { type AssetLine, assetLine } from "../src/asset-line.ts";
import { assetLineText } from "../src/asset-line-text.ts";
import { CLIPLESS, NOT_HERE, storeOfClips, THREE_CLIPS, TWO_AGAIN, TWO_CLIPS } from "./version-store.ts";

const WALK = { name: "walk", seconds: 1 };
const LONGER_WALK = { name: "walk", seconds: 1.5 };
const IDLE = { name: "idle", seconds: 2 };
const WAVE = { name: "wave", seconds: 0.5 };

describe("the clips of the models in the line of versions", () => {
  let line: AssetLine;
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
    const config = { id: "demo", name: "Demo", store: world.store };
    const scope = { dashboard: { projects: [config] }, config, env: {} } as unknown as Scope;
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
