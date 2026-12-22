import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportIcons, ICON_SIZES, MASTER, SMALL } from "../../brand/icons.ts";
import { ICONS, STAGE_ICONS } from "../web/icons.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const lucide = join(root, "node_modules", "lucide-static");

mkdirSync(dist, { recursive: true });
execFileSync(join(root, "node_modules", ".bin", "tsc"), ["-p", join(root, "tsconfig.web.json")], { stdio: "inherit" });

const symbols = [...new Set([...Object.values(ICONS), ...Object.values(STAGE_ICONS)])].map((name) => {
  const svg = readFileSync(join(lucide, "icons", `${name}.svg`), "utf8");
  const body = svg.slice(svg.indexOf(">", svg.indexOf("<svg")) + 1, svg.lastIndexOf("</svg>")).trim();
  return `<symbol id="${name}" viewBox="0 0 24 24">${body}</symbol>`;
});
writeFileSync(join(dist, "icons.svg"), `<svg xmlns="http://www.w3.org/2000/svg">${symbols.join("")}</svg>\n`);
copyFileSync(join(lucide, "LICENSE"), join(dist, "icons.LICENSE.txt"));
for (const file of ["index.html", "welcome.html", "app.css"]) copyFileSync(join(root, "web", file), join(dist, file));
for (const file of readdirSync(join(root, "web", "fonts")))
  copyFileSync(join(root, "web", "fonts", file), join(dist, file));
copyFileSync(MASTER, join(dist, "icon.svg"));
copyFileSync(SMALL, join(dist, "icon-small.svg"));
exportIcons(join(root, "node_modules", ".bin", "tauri"), dist, ICON_SIZES.dashboard);
const xterm = join(root, "node_modules", "@xterm", "xterm");
copyFileSync(join(xterm, "lib", "xterm.mjs"), join(dist, "xterm.mjs"));
copyFileSync(join(xterm, "css", "xterm.css"), join(dist, "xterm.css"));
copyFileSync(join(xterm, "LICENSE"), join(dist, "xterm.LICENSE.txt"));
const three = join(root, "node_modules", "three");
const THREE_FILES: Record<string, string> = {
  "build/three.module.js": "three.module.js",
  "build/three.core.js": "three.core.js",
  "examples/jsm/loaders/GLTFLoader.js": "three-gltf-loader.js",
  "examples/jsm/utils/BufferGeometryUtils.js": "three-buffer-geometry-utils.js",
  "examples/jsm/utils/SkeletonUtils.js": "three-skeleton-utils.js",
  "examples/jsm/controls/OrbitControls.js": "three-orbit-controls.js",
};
const flatImport = (source: string) =>
  source
    .replaceAll("from 'three';", "from './three.module.js';")
    .replace(
      /from '\.\.\/utils\/(\w+)\.js';/g,
      (_, name: string) => `from './${THREE_FILES[`examples/jsm/utils/${name}.js`]}';`,
    );
for (const [from, to] of Object.entries(THREE_FILES)) {
  const flat = flatImport(readFileSync(join(three, from), "utf8"));
  const unresolved = [...flat.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]/gms)]
    .map(([, target]) => target as string)
    .filter((target) => !Object.values(THREE_FILES).includes(target.replace(/^\.\//, "")));
  if (unresolved.length) throw new Error(`${from} imports ${unresolved.join(", ")}, which the build does not copy`);
  writeFileSync(join(dist, to), flat);
}
copyFileSync(join(three, "LICENSE"), join(dist, "three.LICENSE.txt"));
for (const [name, file] of [
  ["addon-fit", "xterm-addon-fit"],
  ["addon-webgl", "xterm-addon-webgl"],
]) {
  const addon = join(root, "node_modules", "@xterm", name);
  copyFileSync(join(addon, "lib", `${name}.mjs`), join(dist, `${file}.mjs`));
  copyFileSync(join(addon, "LICENSE"), join(dist, `${file}.LICENSE.txt`));
}
