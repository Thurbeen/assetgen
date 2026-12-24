import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { subjectColours } from "../../src/references/colours.ts";
import { tempDir } from "../runner/support.ts";

async function coloursIn(shapes: string) {
  const path = join(tempDir("colours"), "figure.png");
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="512">${shapes}</svg>`;
  writeFileSync(path, await sharp(Buffer.from(drawing)).flatten({ background: "#ffffff" }).png().toBuffer());
  return subjectColours(path);
}

test("a subject's colours are those of its parts: no background, no blurred edge, each with a fitting name", async () => {
  const figure = `<circle cx="192" cy="200" r="120" fill="#7a48b8"/><circle cx="80" cy="380" r="50" fill="#9bd13c"/>
    <circle cx="300" cy="380" r="50" fill="#9bd13c"/><circle cx="192" cy="200" r="16" fill="#e85aa0"/>`;
  assert.deepEqual(await coloursIn(figure), [
    { name: "purple", hex: "#7a48b8" },
    { name: "lime green", hex: "#9bd13c" },
    { name: "pink", hex: "#e85aa0" },
  ]);
});

test("a pale figure on white keeps its own colour", async () => {
  const rabbit = `<circle cx="192" cy="256" r="150" fill="#f4f0ea"/><circle cx="192" cy="256" r="20" fill="#e85aa0"/>`;
  assert.deepEqual(
    (await coloursIn(rabbit)).map(({ hex }) => hex),
    ["#f4f0ea", "#e85aa0"],
  );
});

test("no colour is named when the figure cannot be told from its background", async () => {
  const figure = `<circle cx="192" cy="256" r="100" fill="#7a48b8"/>`;
  const scenery = `<rect width="384" height="256" fill="#80b0f0"/><rect y="256" width="384" height="256" fill="#469646"/>`;
  assert.deepEqual(await coloursIn(scenery + figure), []);
  const filling = `<rect width="384" height="512" fill="#c82828"/><rect y="250" x="20" width="344" height="12" fill="#3050d0"/>`;
  assert.deepEqual(await coloursIn(filling), []);
});
