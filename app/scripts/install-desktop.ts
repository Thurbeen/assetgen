import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileOf, ICON_SIZES } from "../../brand/icons.ts";

const TAURI = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const binary = /^name = "([^"]+)"/m.exec(readFileSync(join(TAURI, "Cargo.toml"), "utf8"))?.[1];
if (!binary) throw new Error("no package name in src-tauri/Cargo.toml");
const { productName } = JSON.parse(readFileSync(join(TAURI, "tauri.conf.json"), "utf8")) as { productName: string };
const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
const executable = join(TAURI, "target", "release", binary);
if (/["`$\\%]/.test(executable)) throw new Error(`a desktop entry cannot run ${executable}: move the checkout`);

for (const size of ICON_SIZES.app) {
  const folder = join(data, "icons", "hicolor", `${size}x${size}`, "apps");
  mkdirSync(folder, { recursive: true });
  copyFileSync(join(TAURI, "icons", fileOf(size)), join(folder, `${binary}.png`));
}
mkdirSync(join(data, "applications"), { recursive: true });
writeFileSync(
  join(data, "applications", `${binary}.desktop`),
  [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${productName}`,
    `Exec="${executable}"`,
    `Icon=${binary}`,
    `StartupWMClass=${binary}`,
    "Terminal=false",
    "Categories=Graphics;",
    "",
  ].join("\n"),
);
