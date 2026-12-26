import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GENERIC_PROJECT } from "../../src/project/index.ts";
import { createAsset, originOf, usesByEntry } from "../../src/references/create.ts";
import { addReference } from "../../src/references/library.ts";
import { linkAssets, linkToIdeasOfPictures, unlinkAsset } from "../../src/references/links.ts";
import { createProposed, proposeAssets, proposeFromIdeas } from "../../src/references/proposals.ts";
import { MAX_PROPOSALS, readProposals, saveProposals } from "../../src/references/proposals-file.ts";
import { LIMITS, type Proposal } from "../../src/schema/references.ts";
import { makeWorld } from "../runner/support.ts";
import { flatPng } from "./pictures.ts";

const PROJECT = GENERIC_PROJECT;
const PERSON = "owner";
const AGENT = "Fleet Task painter";

async function harbour() {
  const { store } = makeWorld();
  const idea = (title: string) => addReference(store, { title, note: `About ${title}`, state: "ready", by: PERSON });
  const [glass, rope] = [await idea("Glass"), await idea("Rope")];
  return { store, glass, rope };
}

const lantern = (entries: string[]) => ({ name: "lantern", kind: "prop", prompt: "A brass lantern", entries });
const rowsFor = (store: string, asset: string) => readProposals(store).filter((row) => row.asset === asset);

test("a link to an asset created from the list leaves the record of who asked for it as it was", async () => {
  const { store, glass, rope } = await harbour();
  const [row] = (await proposeAssets(store, PROJECT, [lantern([glass.id])], PERSON)).added;
  assert.ok(row);
  const { proposal } = await createProposed(store, PROJECT, row);

  for (const entries of [[glass.id], [glass.id, rope.id]])
    await linkAssets(store, [{ asset: "lantern", entries }], AGENT);
  const [created, link, ...others] = rowsFor(store, "lantern");
  assert.deepEqual([created, others], [proposal, []]);
  assert.deepEqual([link?.entries, link?.proposed_by], [[glass.id, rope.id], AGENT]);
  assert.deepEqual(usesByEntry(store).get(glass.id), [{ asset: "lantern" }], "drawn from it, not only linked");
  assert.deepEqual(usesByEntry(store).get(rope.id), [{ asset: "lantern", linked_by: AGENT }]);

  const queue = join(store, "_pipeline", "queue");
  renameSync(queue, `${queue}-away`);
  assert.deepEqual(
    originOf(store, "lantern")?.entries.map(({ id }) => id),
    [glass.id, rope.id],
    "an idea in both rows is named once",
  );
  renameSync(`${queue}-away`, queue);

  await unlinkAsset(store, "lantern", []);
  assert.deepEqual(rowsFor(store, "lantern"), [{ ...proposal, entries: [] }]);
  assert.deepEqual(
    originOf(store, "lantern")?.entries.map(({ id }) => id),
    [glass.id],
    "what it was drawn from stays",
  );
});

test("a link made before the list says its row is created leaves both rows with their own ideas", async () => {
  const { store, glass, rope } = await harbour();
  const [row] = (await proposeAssets(store, PROJECT, [lantern([glass.id])], PERSON)).added;
  assert.ok(row);
  await createAsset(store, PROJECT, { id: "lantern", kind: "prop", prompt: row.prompt, entries: row.entries });
  await linkAssets(store, [{ asset: "lantern", entries: [rope.id] }], AGENT);
  assert.deepEqual(
    rowsFor(store, "lantern").map(({ state, entries }) => [state, entries]),
    [
      ["created", [glass.id]],
      ["created", [rope.id]],
    ],
  );
});

test("an asset whose name a row cannot hold is refused by its name", async () => {
  const { store, glass } = await harbour();
  const long = "a".repeat(LIMITS.assetName + 1);
  for (const asset of [long, "_old"]) {
    mkdirSync(join(store, asset));
    writeFileSync(join(store, asset, "manifest.json"), "{}");
    await assert.rejects(
      linkAssets(store, [{ asset, entries: [glass.id] }], AGENT),
      new RegExp(`${asset} cannot be linked`),
    );
  }
});

test("600 links leave room for proposed assets, and the limit of waiting ones still holds", async () => {
  const { store, glass } = await harbour();
  const link = (n: number): Proposal => ({
    id: `link-${n}`,
    state: "created",
    name: `prop-${n}`,
    kind: "prop",
    prompt: "",
    entries: [glass.id],
    asset: `prop-${n}`,
    proposed_by: AGENT,
    proposed_at: "2026-01-01T00:00:00Z",
  });
  saveProposals(
    store,
    Array.from({ length: 600 }, (_, n) => link(n)),
  );
  await proposeAssets(store, PROJECT, [lantern([glass.id])], AGENT);
  assert.equal(readProposals(store).length, 601);

  const full = Array.from({ length: MAX_PROPOSALS }, (_, n) => ({ ...lantern([]), name: `wanted-${n}` }));
  await assert.rejects(proposeAssets(store, PROJECT, full, AGENT), /at most 500 assets that wait/);
  assert.equal(readProposals(store).length, 601, "nothing of a refused file is kept");
});

test("a group is not proposed when two links together name exactly its ideas", async () => {
  const { store } = makeWorld();
  const ready = { group: "Ropes", state: "ready", by: PERSON } as const;
  const written = await addReference(store, { ...ready, title: "Rope", note: "Thick rope" });
  const drawn = await addReference(store, { ...ready, title: "Coil", bytes: await flatPng("#207040") });
  mkdirSync(join(store, "rope-coil"));
  writeFileSync(
    join(store, "rope-coil", "manifest.json"),
    JSON.stringify({ id: "rope-coil", kind: "prop", rounds: {} }),
  );
  await linkAssets(store, [{ asset: "rope-coil", entries: [written.id] }], PERSON);
  await linkToIdeasOfPictures(store, [{ asset: "rope-coil", sha256s: [drawn.picture?.sha256 ?? ""] }], AGENT);
  assert.equal(rowsFor(store, "rope-coil").length, 2);
  assert.deepEqual((await proposeFromIdeas(store, PROJECT, AGENT)).added, []);
});

test("a group is not proposed when the list and a link together name exactly its ideas", async () => {
  const { store } = makeWorld();
  const ready = { group: "Lights", state: "ready", by: PERSON } as const;
  const written = await addReference(store, { ...ready, title: "Glow", note: "Warm glow" });
  const drawn = await addReference(store, { ...ready, title: "Glass", bytes: await flatPng("#207040") });
  const [row] = (await proposeAssets(store, PROJECT, [lantern([written.id])], PERSON)).added;
  assert.ok(row);
  await createProposed(store, PROJECT, row);
  await linkToIdeasOfPictures(store, [{ asset: "lantern", sha256s: [drawn.picture?.sha256 ?? ""] }], AGENT);
  assert.deepEqual((await proposeFromIdeas(store, PROJECT, AGENT)).added, []);
});
