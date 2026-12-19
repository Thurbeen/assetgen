import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BRAND = dirname(fileURLToPath(import.meta.url));
export const MASTER = join(BRAND, "icon.svg");
export const SMALL = join(BRAND, "icon-small.svg");
export const SMALLEST_MASTER_SIZE = 48;
export const STAMP = "exported-icons.json";

export const ICON_SIZES = {
  app: [16, 32, 48, 64, 128, 256, 512],
  dashboard: [32, 180, 192, 512],
} as const;

export const fileOf = (size: number) => `${size}x${size}.png`;
export const sourceOf = (size: number) => (size < SMALLEST_MASTER_SIZE ? SMALL : MASTER);
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function pngSize(file: string): number[] {
  const header = readFileSync(file).subarray(16, 24);
  return [header.readUInt32BE(0), header.readUInt32BE(4)];
}

export function exportIcons(tauri: string, out: string, sizes: readonly number[]): void {
  mkdirSync(out, { recursive: true });
  for (const source of [SMALL, MASTER]) {
    const fromSource = sizes.filter((size) => sourceOf(size) === source);
    if (fromSource.length === 0) continue;
    execFileSync(tauri, ["icon", source, "--png", fromSource.join(","), "--output", out], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
  const stamp = Object.fromEntries(sizes.map((size) => [fileOf(size), digest(sourceOf(size))]));
  writeFileSync(join(out, STAMP), `${JSON.stringify(stamp, null, 2)}\n`);
}

export function iconProblems(out: string, sizes: readonly number[]): string[] {
  const stampFile = join(out, STAMP);
  const stamp: Record<string, string> = existsSync(stampFile) ? JSON.parse(readFileSync(stampFile, "utf8")) : {};
  return sizes.flatMap((size) => {
    const file = fileOf(size);
    if (!existsSync(join(out, file))) return [`${file} is missing`];
    if (stamp[file] !== digest(sourceOf(size)))
      return [`${file} was not exported from the current ${basename(sourceOf(size))}`];
    const [width, height] = pngSize(join(out, file));
    return width === size && height === size ? [] : [`${file} is ${width}x${height}`];
  });
}

if (import.meta.main) {
  const [target, out] = process.argv.slice(2);
  if (target !== "app" && target !== "dashboard") throw new Error("usage: icons.ts app|dashboard <output folder>");
  exportIcons(join(process.cwd(), "node_modules", ".bin", "tauri"), out, ICON_SIZES[target]);
}
