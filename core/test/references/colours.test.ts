import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { subjectColours } from "../../src/references/colours.ts";
import { tempDir } from "../runner/support.ts";

test("a subject's colours are those of its parts: no background, no blurred edge, each with a fitting name", async () => {
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="512">
    <rect width="384" height="512" fill="#fff"/><circle cx="192" cy="200" r="120" fill="#7a48b8"/>
    <circle cx="80" cy="380" r="50" fill="#9bd13c"/><circle cx="300" cy="380" r="50" fill="#9bd13c"/>
    <circle cx="192" cy="200" r="16" fill="#e85aa0"/></svg>`;
  const path = join(tempDir("colours"), "figure.png");
  writeFileSync(path, await sharp(Buffer.from(drawing)).png().toBuffer());
  assert.deepEqual(await subjectColours(path), [
    { name: "purple", hex: "#7a48b8" },
    { name: "lime green", hex: "#9bd13c" },
    { name: "pink", hex: "#e85aa0" },
  ]);
});
