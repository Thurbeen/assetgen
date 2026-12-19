import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileOf, ICON_SIZES } from "../../brand/icons.ts";

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const TAURI = join(APP, "src-tauri");
const data = mkdtempSync(join(tmpdir(), "assetsmith-desktop-"));

after(() => rmSync(data, { recursive: true, force: true }));

test("the desktop entry is named after the window's app id and shows the exported icons in every size", () => {
  execFileSync(process.execPath, [join(APP, "scripts", "install-desktop.ts")], {
    env: { ...process.env, XDG_DATA_HOME: data },
  });
  const binary = /^name = "([^"]+)"/m.exec(readFileSync(join(TAURI, "Cargo.toml"), "utf8"))?.[1];
  const { productName } = JSON.parse(readFileSync(join(TAURI, "tauri.conf.json"), "utf8")) as { productName: string };
  const entry = readFileSync(join(data, "applications", `${binary}.desktop`), "utf8");
  assert.match(entry, new RegExp(`^Name=${productName}$`, "m"));
  assert.match(entry, new RegExp(`^Icon=${binary}$`, "m"));
  assert.match(entry, new RegExp(`^Exec=${join(TAURI, "target", "release", `${binary}`)}$`, "m"));
  assert.match(entry, new RegExp(`^StartupWMClass=${binary}$`, "m"));
  for (const size of ICON_SIZES.app) {
    const installed = join(data, "icons", "hicolor", `${size}x${size}`, "apps", `${binary}.png`);
    assert.deepEqual(readFileSync(installed), readFileSync(join(TAURI, "icons", fileOf(size))), installed);
  }
});
