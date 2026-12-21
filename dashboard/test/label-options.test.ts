import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..", "..");
const SHIPPED = ["dashboard/web", "dashboard/src", "core/src", "docs"];
const REJECTED_OPTION = /\bD[1-4]\b|revisable/;

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : files(path);
    return /\.(ts|css|html|md)$/.test(entry.name) ? [path] : [];
  });

test("no label or stage grouping names a rejected D1 to D4 option, and nothing is marked revisable", () => {
  const traces = SHIPPED.flatMap((dir) => files(join(ROOT, dir)))
    .flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .map((line, index) => ({ line, at: `${relative(ROOT, path)}:${index + 1}` })),
    )
    .filter(({ line }) => REJECTED_OPTION.test(line))
    .map(({ at }) => at);
  assert.deepEqual(traces, []);
});
