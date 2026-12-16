import assert from "node:assert/strict";
import { test } from "node:test";
import { accentOf, type Palette, recolour } from "../../src/stages/palette.ts";

const SOLID = {
  style: "A painted model.",
  edit_style: "Redraw it as a painted model.",
};
const FLAT = { style: "A flat icon." };
const PALETTE: Palette = {
  accents: ["red", "green", "blue"],
  replaced: ["gold and silver", "gold", "silver"],
  accent_sentence: "Its accent colour is",
  styles: { hero: SOLID },
  default_style: FLAT,
};

test("an asset's accent colour is the one the checksum of its id picks", () => {
  assert.deepEqual(
    Object.fromEntries(["hero", "crate", "sword", "shield"].map((id) => [id, accentOf(id, PALETTE.accents)])),
    { hero: "red", crate: "green", sword: "red", shield: "green" },
  );
});

test("recolouring puts the accent in the description and gives the style of the asset's kind", () => {
  const accent = accentOf("hero", PALETTE.accents);
  const hero = recolour(
    {
      id: "hero",
      kind: "hero",
      description: "a hero with gold and silver runes.",
      concept: { width: 768 },
    },
    PALETTE,
  );
  assert.equal(hero.description, `a hero with ${accent} runes. Its accent colour is ${accent}`);
  assert.deepEqual(hero.concept, { width: 768, ...SOLID });
  assert.equal(hero.accent, accent);
  assert.deepEqual(recolour({ id: "icon-crate", kind: "icon", description: "a crate" }, PALETTE).concept, FLAT);
});

test("recolouring leaves the entry it was given as it was", () => {
  const entry = {
    id: "hero",
    kind: "hero",
    description: "a hero",
    concept: { width: 768 },
  };
  recolour(entry, PALETTE);
  assert.deepEqual(entry, {
    id: "hero",
    kind: "hero",
    description: "a hero",
    concept: { width: 768 },
  });
});
