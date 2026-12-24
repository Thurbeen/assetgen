import assert from "node:assert/strict";
import { test } from "node:test";
import { decideDirection, proposeDirection, tokensOver } from "../../src/references/direction.ts";
import { draftDirection } from "../../src/references/draft.ts";
import { addReference } from "../../src/references/library.ts";
import { makeWorld } from "../runner/support.ts";
import { flatPng } from "./pictures.ts";

const project = (style: string) => ({ style: { concept: style, edit: style } }) as Parameters<typeof draftDirection>[1];
const lead = async (store: string, hex: string) =>
  addReference(store, {
    bytes: await flatPng(hex),
    title: hex,
    state: "ready",
    pinned: true,
    takes: ["palette"],
    by: "owner",
  });
const RULES = {
  style: "Painted wood under a low sun.",
  palette: [{ name: "sea", hex: "#19827d" }],
  do: ["Round every corner"],
  dont: ["Chrome"],
};
const inForce = async (store: string, rules: object) => {
  const { version } = await proposeDirection(store, rules, "owner");
  await decideDirection(store, version, "confirmed", "owner");
};

test("a new draft keeps the rules in force and takes its colours from the pictures that lead", async () => {
  const { store } = makeWorld();
  await inForce(store, RULES);
  await lead(store, "#c82828");
  const draft = await draftDirection(store, project("Plain."));
  assert.deepEqual([draft.style, draft.do, draft.dont], [RULES.style, RULES.do, RULES.dont]);
  assert.deepEqual(
    draft.palette.map(({ name }) => name),
    ["red"],
  );
});

test("a draft keeps the colours in force when no picture lends any", async () => {
  const { store } = makeWorld();
  await inForce(store, RULES);
  assert.deepEqual((await draftDirection(store, project("Plain."))).palette, RULES.palette);
});

test("a draft from a long style text is short enough to be proposed", async () => {
  const { store } = makeWorld();
  for (const hex of ["#c82828", "#19827d", "#ebcd3c", "#325ac8", "#f5f5f5", "#141414"]) await lead(store, hex);
  const draft = await draftDirection(store, project("Loud, bright, odd. ".repeat(60)));
  assert.equal((await proposeDirection(store, draft, "owner")).version, 1);
});

test("a draft gives up colours before it gives up the style or the rules in force", async () => {
  const { store } = makeWorld();
  const eightTimes = (rule: string) => ({ style: "Painted wood.", palette: [], do: Array(8).fill(rule), dont: [] });
  let rule = "Round every corner";
  while (tokensOver(eightTimes(`${rule} again`)) <= 0) rule = `${rule} again`;
  const rules = eightTimes(rule);
  await inForce(store, rules);
  for (const hex of ["#c82828", "#19827d", "#ebcd3c"]) await lead(store, hex);
  const draft = await draftDirection(store, project("Plain."));
  assert.deepEqual([draft.style, draft.do], [rules.style, rules.do]);
  assert.equal((await proposeDirection(store, draft, "owner")).version, 2);
});

test("a style sentence a person confirmed is never cut: the colours go first", async () => {
  const { store } = makeWorld();
  const styled = (rule: string) => ({
    style: "Painted wood under a low sun. ".repeat(10).trim(),
    palette: [],
    do: Array(4).fill(rule),
    dont: [],
  });
  let rule = "Round every corner";
  while (tokensOver(styled(`${rule} again`)) <= 0) rule = `${rule} again`;
  await inForce(store, styled(rule));
  for (const hex of ["#c82828", "#19827d", "#ebcd3c"]) await lead(store, hex);
  assert.equal((await draftDirection(store, project("Plain."))).style, styled(rule).style);
});

for (const { what, style } of [
  { what: "a blank style text", style: "  " },
  { what: "a long style text with no spaces inside", style: ` ${"wood".repeat(300)}` },
])
  test(`${what} still gives a draft that can be proposed`, async () => {
    const { store } = makeWorld();
    await lead(store, "#c82828");
    const draft = await draftDirection(store, project(style));
    assert.equal((await proposeDirection(store, draft, "owner")).version, 1);
  });
