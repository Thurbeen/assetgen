import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GENERIC_PROJECT } from "../../src/project/index.ts";
import {
  addReference,
  editReference,
  readLibrary,
  removeReference,
  renameGroup,
} from "../../src/references/library.ts";
import { createAsset } from "../../src/references/create.ts";
import { createProposed, editProposal, proposeAssets, proposeFromIdeas } from "../../src/references/proposals.ts";
import { PROPOSALS_FILE, readProposals } from "../../src/references/proposals-file.ts";
import { readQueue } from "../../src/runner/queue.ts";
import type { ProposalEdit } from "../../src/schema/references.ts";
import { makeWorld } from "../runner/support.ts";
import { flatPng } from "./pictures.ts";

const by = "owner";
const PROJECT = GENERIC_PROJECT;

async function dock() {
  const { store } = makeWorld();
  const picture = async (title: string, hex: string, more: object = {}) =>
    addReference(store, { bytes: await flatPng(hex), title, state: "ready", group: "Dock props", by, ...more });
  const crate = await picture("Crate", "#19827d", { note: "Chunky planks" });
  const rope = await picture("Rope", "#c82828");
  await picture("Unsure", "#325ac8", { state: "draft" });
  await picture("Loose", "#ebcd3c", { group: "" });
  const lamp = await addReference(store, { title: "Storm lamp", note: "A lamp with a red glass", state: "ready", by });
  await addReference(store, { title: "Fog horn", note: "A brass horn", by });
  return { store, picture, crate, rope, lamp };
}

test("a list has one row per group with a ready idea and one per ungrouped written idea", async () => {
  const { store, crate, rope, lamp } = await dock();
  const { added } = await proposeFromIdeas(store, PROJECT, by);
  assert.deepEqual(
    added.map(({ name, kind, prompt, entries, state }) => [name, kind, prompt, entries, state]),
    [
      ["dock-props", "prop", "Dock props: Chunky planks", [crate.id, rope.id], "proposed"],
      ["storm-lamp", "prop", "A lamp with a red glass", [lamp.id], "proposed"],
    ],
  );
  assert.equal(readQueue(store).length, 0, "nothing is created by proposing");
});

test("proposing again adds only what is new and keeps edited and dismissed rows", async () => {
  const { store, picture } = await dock();
  const { added } = await proposeFromIdeas(store, PROJECT, by);
  const [group, lamp] = added;
  assert.ok(group && lamp);
  await editProposal(store, PROJECT, group.id, { name: "cargo", prompt: "A stack of crates" });
  await editProposal(store, PROJECT, lamp.id, { state: "dismissed" });
  await picture("Buoy", "#9acd32", { group: "Water" });
  const again = await proposeFromIdeas(store, PROJECT, by);
  assert.deepEqual(
    again.added.map(({ name }) => name),
    ["water"],
  );
  assert.deepEqual(
    readProposals(store).map(({ name, state }) => [name, state]),
    [
      ["cargo", "proposed"],
      ["storm-lamp", "dismissed"],
      ["water", "proposed"],
    ],
  );
  assert.deepEqual((await proposeFromIdeas(store, PROJECT, by)).added, []);
});

test("a group of many pictures is proposed with as many as an image can use, leading ones first", async () => {
  const { store, picture } = await dock();
  const lead = await picture("Lead", "#101010", { pinned: true });
  await picture("Fifth", "#a0a0a0");
  const [row] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.equal(row?.entries.length, 3);
  assert.equal(row?.entries[0], lead.id);
});

test("names never clash with another row or an asset, and a title with no letter still gives one", async () => {
  const { store } = makeWorld();
  for (const title of ["Rope", "rope", "灯台"])
    await addReference(store, { title, note: `About ${title}`, state: "ready", by });
  const { added } = await proposeFromIdeas(store, PROJECT, by);
  assert.deepEqual(
    added.map(({ name }) => name),
    ["rope", "rope-2", "asset"],
  );
});

test("creating makes exactly the rows as they were shown, and a changed or created row is refused", async () => {
  const { store, crate, rope } = await dock();
  const [group, lamp] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(group && lamp);
  const { proposal } = await createProposed(store, PROJECT, group);
  assert.deepEqual([proposal.state, proposal.asset, proposal.entries], ["created", "dock-props", [crate.id, rope.id]]);
  assert.deepEqual(
    readQueue(store).map(({ batch }) => batch.name),
    ["previews-dock-props"],
  );
  await assert.rejects(createProposed(store, PROJECT, proposal), /already created/);
  await assert.rejects(editProposal(store, PROJECT, group.id, { name: "other" }), /already created/);
  await editProposal(store, PROJECT, lamp.id, { prompt: "A lamp with a blue glass" });
  await assert.rejects(createProposed(store, PROJECT, lamp), /changed since/);
  assert.equal(readQueue(store).length, 1);
});

test("a row whose idea is gone or a draft again is refused in words and stays proposed", async () => {
  const { store, crate, lamp } = await dock();
  const [group, light] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(group && light);
  await removeReference(store, lamp.id);
  await editReference(store, crate.id, { state: "draft" });
  await editProposal(store, PROJECT, group.id, { prompt: "Still editable" });
  await assert.rejects(createProposed(store, PROJECT, light), /no entry/);
  await assert.rejects(createProposed(store, PROJECT, { ...group, prompt: "Still editable" }), /is a draft/);
  assert.deepEqual(
    readProposals(store).map(({ state }) => state),
    ["proposed", "proposed"],
  );
});

test("rows can be proposed by hand from ideas; unknown kinds, unknown ideas and bad names are refused", async () => {
  const { store, crate } = await dock();
  const row = { name: "crate", kind: "prop", prompt: "One crate", entries: [crate.id] };
  const { added } = await proposeAssets(store, PROJECT, [row], "Fleet Task painter");
  assert.deepEqual([added[0]?.proposed_by, added[0]?.entries], ["Fleet Task painter", [crate.id]]);
  await assert.rejects(proposeAssets(store, PROJECT, [{ ...row, kind: "boat" }], by), /boat/);
  await assert.rejects(proposeAssets(store, PROJECT, [{ ...row, entries: ["missing"] }], by), /no entry/);
  await assert.rejects(proposeAssets(store, PROJECT, [{ ...row, name: "../up" }], by), /name/);
  await assert.rejects(proposeAssets(store, PROJECT, [{ ...row, prompt: " " }], by), /what it is/);
  assert.equal(readProposals(store).length, 1);
});

test("a row may name a draft picture as its subject, and creating it says which idea to mark ready", async () => {
  const { store, picture, crate } = await dock();
  const bell = await picture("Bell", "#7a5c1e", { state: "draft" });
  const row = { name: "bell", kind: "prop", prompt: "A bell", entries: [bell.id], subject: bell.id };
  const [added] = (await proposeAssets(store, PROJECT, [row], by)).added;
  assert.ok(added);
  assert.equal(added.subject, bell.id);
  const edited = await editProposal(store, PROJECT, added.id, { entries: [bell.id, crate.id] });
  assert.deepEqual([edited.subject, edited.entries], [bell.id, [bell.id, crate.id]]);
  assert.equal((await editProposal(store, PROJECT, added.id, { subject: bell.id })).subject, bell.id);
  await assert.rejects(createProposed(store, PROJECT, edited), /bell: Bell \(\w+\) is a draft: mark it ready/);
  await assert.rejects(
    createAsset(store, PROJECT, { id: "bell", kind: "prop", prompt: "A bell", entries: [], subject: bell.id }),
    /Bell \(\w+\) is a draft: mark it ready/,
  );
  const horn = readLibrary(store).find(({ title }) => title === "Fog horn");
  assert.ok(horn);
  await assert.rejects(editProposal(store, PROJECT, added.id, { subject: horn.id }), /has no picture/);
  assert.equal(readQueue(store).length, 0);
  await editReference(store, bell.id, { state: "ready" });
  assert.equal((await createProposed(store, PROJECT, edited)).proposal.state, "created");
});

test("a row of more pictures than an image can use is refused, drafts or not", async () => {
  const { store, picture } = await dock();
  const entries: string[] = [];
  for (const hex of ["#101010", "#404040", "#707070", "#a0a0a0"])
    entries.push((await picture(`Grey ${hex}`, hex, { state: "draft" })).id);
  const row = { name: "stone", kind: "prop", prompt: "A stone", entries };
  await assert.rejects(proposeAssets(store, PROJECT, [row], by), /at most 3 pictures/);
  assert.equal((await proposeAssets(store, PROJECT, [{ ...row, entries: entries.slice(1) }], by)).added.length, 1);
});

test("a renamed group is not proposed again, even when the row's ideas were changed", async () => {
  const { store, crate } = await dock();
  const [group] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(group);
  await editProposal(store, PROJECT, group.id, { entries: [crate.id] });
  await renameGroup(store, "Dock props", "Harbour");
  assert.deepEqual((await proposeFromIdeas(store, PROJECT, by)).added, []);
});

test("a row whose asset was queued before the list could say so is marked created, not made twice", async () => {
  const { store } = await dock();
  const [group] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(group);
  const { name: id, kind, prompt, entries } = group;
  await createAsset(store, PROJECT, { id, kind, prompt, entries });
  const { proposal } = await createProposed(store, PROJECT, group);
  assert.deepEqual([proposal.state, proposal.asset, readQueue(store).length], ["created", id, 1]);
});

test("a row is stored as the page shows it, so it can be created from there", async () => {
  const { store, crate } = await dock();
  const row = { name: "crate-", kind: "prop", prompt: " One crate\r\non a pier ", entries: [crate.id] };
  const [added] = (await proposeAssets(store, PROJECT, [row], by)).added;
  assert.deepEqual([added?.name, added?.prompt], ["crate", "One crate\non a pier"]);
  await addReference(store, { title: "Bell", note: `${"a".repeat(1998)} b`, group: "", state: "ready", by });
  await addReference(store, { title: "Rope", note: `${"a".repeat(1992)} b\r\nc`, group: "Knots", state: "ready", by });
  for (const { prompt } of (await proposeFromIdeas(store, PROJECT, by)).added) {
    assert.equal(prompt, prompt.trim());
    assert.doesNotMatch(prompt, /\r/);
  }
});

test("a row of another kind or with other ideas than were shown is refused", async () => {
  const { store, crate } = await dock();
  const [group] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(group);
  await assert.rejects(createProposed(store, PROJECT, { ...group, kind: "character" }), /changed since/);
  await assert.rejects(createProposed(store, PROJECT, { ...group, entries: [crate.id] }), /changed since/);
});

test("a queued asset stands for one row of the same kind only", async () => {
  const { store, crate } = await dock();
  const row = { name: "crate", kind: "prop", prompt: "One crate", entries: [crate.id] };
  const { added } = await proposeAssets(store, PROJECT, [row, row, { ...row, kind: "character" }], by);
  const [first, twin, other] = added;
  assert.ok(first && twin && other);
  await assert.rejects(
    createAsset(store, PROJECT, { id: "crate", kind: "prop", prompt: "One crate", entries: [crate.id] }).then(() =>
      createProposed(store, PROJECT, other),
    ),
    /already exists/,
  );
  assert.equal((await createProposed(store, PROJECT, first)).proposal.state, "created");
  await assert.rejects(createProposed(store, PROJECT, twin), /already exists/);
});

test("a list that cannot be read refuses a group's new name whole", async () => {
  const { store } = await dock();
  writeFileSync(join(store, PROPOSALS_FILE), "{");
  await assert.rejects(renameGroup(store, "Dock props", "Harbour"));
  assert.ok(readLibrary(store).some(({ group }) => group === "Dock props"));
});

test("a long title gives a short name that ends at a whole word", async () => {
  const { store } = await dock();
  await addReference(store, { title: "Every prop looks repaired at least once", note: "Patches", state: "ready", by });
  for (const title of [
    "Unpronounceablelighthousekeeper",
    "concept_final_render_storm_lamp",
    "A supercalifragilisticexpialidocious lamp",
  ])
    await addReference(store, { title, note: "One more", state: "ready", by });
  const names = (await proposeFromIdeas(store, PROJECT, by)).added.map(({ name }) => name);
  assert.deepEqual(names.slice(2), [
    "every-prop-looks",
    "unpronounceablelighthous",
    "concept_final_render",
    "a-supercalifragilisticex",
  ]);
});

test("a row keeps its subject: set, carried into the asset, and cleared", async () => {
  const { store, crate, rope } = await dock();
  const [row] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(row);
  assert.equal(row.subject, undefined, "every picture is style until someone says otherwise");
  const edited = await editProposal(store, PROJECT, row.id, { subject: rope.id });
  assert.equal(edited.subject, rope.id);
  assert.deepEqual(edited.entries, [rope.id, crate.id]);
  const without = await editProposal(store, PROJECT, row.id, { entries: [crate.id] });
  assert.deepEqual([without.subject, without.entries], [undefined, [crate.id]], "ideas without the subject clear it");
  await editProposal(store, PROJECT, row.id, { subject: rope.id });
  assert.equal((await editProposal(store, PROJECT, row.id, { subject: "" })).subject, undefined);
  const { id, name, kind, prompt, entries } = await editProposal(store, PROJECT, row.id, { subject: crate.id });
  await assert.rejects(createProposed(store, PROJECT, { id, name, kind, prompt, entries }), /changed since/);
  await createProposed(store, PROJECT, { id, name, kind, prompt, entries, subject: crate.id });
  assert.equal(readQueue(store)[0]?.batch.assets[0]?.brief?.subject, crate.id);
});

test("a row keeps the pose of its subject until its kind or its subject changes", async () => {
  const { store, rope } = await dock();
  const [row] = (await proposeFromIdeas(store, PROJECT, by)).added;
  assert.ok(row);
  const edit = (changes: ProposalEdit) => editProposal(store, PROJECT, row.id, changes);
  assert.equal((await edit({ kind: "creature", subject: rope.id, pose: "four-legs" })).pose, "four-legs");
  assert.equal((await edit({ prompt: "A walking rope" })).pose, "four-legs");
  await assert.rejects(edit({ kind: "prop", pose: "four-legs" }), /no pose to choose/);
  assert.equal((await edit({ kind: "character" })).pose, undefined, "another kind goes back to its usual pose");
  await edit({ kind: "creature", pose: "four-legs" });
  const crate = readLibrary(store).find(({ title }) => title === "Crate");
  assert.equal((await edit({ subject: crate?.id ?? "" })).pose, undefined, "another subject may have other legs");
  await edit({ pose: "four-legs" });
  assert.equal((await edit({ subject: "" })).pose, undefined);
  const { id, name, kind, prompt, entries } = await edit({ subject: rope.id, pose: "as-drawn" });
  const shown = { id, name, kind, prompt, entries, subject: rope.id };
  await assert.rejects(createProposed(store, PROJECT, shown), /changed since/);
  await createProposed(store, PROJECT, { ...shown, pose: "as-drawn" });
  assert.equal(readQueue(store)[0]?.batch.assets[0]?.brief?.pose, "as-drawn");
});
