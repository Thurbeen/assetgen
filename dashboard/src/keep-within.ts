import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export function keepWithin(folder: string, mostBytes: number) {
  const newestFirst = readdirSync(folder)
    .map((name) => join(folder, name))
    .flatMap((path) => {
      const found = statSync(path, { throwIfNoEntry: false });
      return found ? [{ path, size: found.size, at: found.mtimeMs }] : [];
    })
    .sort((a, b) => b.at - a.at);
  let bytes = 0;
  for (const { path, size } of newestFirst) {
    bytes += size;
    if (bytes > mostBytes) rmSync(path, { force: true });
  }
}
