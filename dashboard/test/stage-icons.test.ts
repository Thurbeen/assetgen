import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RESULT_ICONS } from "../web/icons.ts";

const LUCIDE = join(import.meta.dirname, "..", "node_modules", "lucide-static", "icons");

test("each result a step can make has an icon from the icon set, each its own", () => {
  const icons = Object.values(RESULT_ICONS);
  assert.equal(new Set(icons).size, icons.length);
  for (const name of icons) assert.ok(existsSync(join(LUCIDE, `${name}.svg`)), `${name} is in the icon set`);
});
