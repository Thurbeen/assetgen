import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { STEP_KINDS } from "../../core/src/pipeline.ts";
import { STAGE_ICONS } from "../web/icons.ts";

const LUCIDE = join(import.meta.dirname, "..", "node_modules", "lucide-static", "icons");

test("every step kind and the gate have an icon from the icon set, each its own", () => {
  const kinds = [...STEP_KINDS, "gate"];
  assert.deepEqual(Object.keys(STAGE_ICONS).sort(), kinds.sort());
  const icons = Object.values(STAGE_ICONS);
  assert.equal(new Set(icons).size, icons.length);
  for (const name of icons) assert.ok(existsSync(join(LUCIDE, `${name}.svg`)), `${name} is in the icon set`);
});
