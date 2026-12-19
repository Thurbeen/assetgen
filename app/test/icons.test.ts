import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileOf, ICON_SIZES, iconProblems, STAMP } from "../../brand/icons.ts";

const TAURI = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const ICONS = join(TAURI, "icons");

test("the bundle lists every app icon size, largest first for the window", () => {
  const config = JSON.parse(readFileSync(join(TAURI, "tauri.conf.json"), "utf8")) as { bundle: { icon: string[] } };
  const largestFirst = [...ICON_SIZES.app].sort((a, b) => b - a);
  assert.deepEqual(
    config.bundle.icon,
    largestFirst.map((size) => `icons/${fileOf(size)}`),
  );
});

test("the build exported every app icon from the current masters", () => {
  assert.deepEqual(iconProblems(ICONS, ICON_SIZES.app), []);
});

test("the check names an icon that is missing, the wrong size or older than its master", () => {
  const copy = mkdtempSync(join(tmpdir(), "assetsmith-icons-"));
  try {
    cpSync(ICONS, copy, { recursive: true });
    rmSync(join(copy, fileOf(16)));
    cpSync(join(copy, fileOf(48)), join(copy, fileOf(64)));
    const stamp = JSON.parse(readFileSync(join(copy, STAMP), "utf8")) as Record<string, string>;
    writeFileSync(join(copy, STAMP), JSON.stringify({ ...stamp, [fileOf(512)]: "an older master" }));
    assert.deepEqual(iconProblems(copy, ICON_SIZES.app), [
      `${fileOf(16)} is missing`,
      `${fileOf(64)} is 48x48`,
      `${fileOf(512)} was not exported from the current icon.svg`,
    ]);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
