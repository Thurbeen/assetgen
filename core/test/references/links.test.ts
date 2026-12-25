import assert from "node:assert/strict";
import { test } from "node:test";
import { GENERIC_PROJECT } from "../../src/project/index.ts";
import { createAsset, originOf, usesByEntry } from "../../src/references/create.ts";
import { addReference } from "../../src/references/library.ts";
import { linkAssets, unlinkAsset } from "../../src/references/links.ts";
import { createProposed, proposeAssets } from "../../src/references/proposals.ts";
import { MAX_PROPOSALS, readProposals, saveProposals } from "../../src/references/proposals-file.ts";
import type { Proposal } from "../../src/schema/references.ts";
import { makeWorld } from "../runner/support.ts";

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

test("linking an asset created from the list changes its ideas and keeps what was asked for", async () => {
  const { store, glass, rope } = await harbour();
  const [row] = (await proposeAssets(store, PROJECT, [lantern([glass.id])], PERSON)).added;
  assert.ok(row);
  await createProposed(store, PROJECT, row);

  await linkAssets(store, [{ asset: "lantern", entries: [glass.id, rope.id] }], AGENT);
  const [linked, ...others] = rowsFor(store, "lantern");
  assert.deepEqual(others, []);
  assert.deepEqual(
    [linked?.id, linked?.prompt, linked?.entries, linked?.proposed_by],
    [row.id, "A brass lantern", [glass.id, rope.id], AGENT],
  );
  assert.deepEqual(usesByEntry(store).get(glass.id), [{ asset: "lantern" }], "drawn from it, not only linked");
  assert.deepEqual(usesByEntry(store).get(rope.id), [{ asset: "lantern", linked_by: AGENT }]);

  await unlinkAsset(store, "lantern", []);
  const [kept] = rowsFor(store, "lantern");
  assert.deepEqual(kept, { ...linked, entries: [] });
  assert.deepEqual(
    originOf(store, "lantern")?.entries.map(({ id }) => id),
    [glass.id],
    "what it was drawn from stays",
  );
});

test("a link made before the list says its row is created does not stop that row from being marked", async () => {
  const { store, glass, rope } = await harbour();
  const [row] = (await proposeAssets(store, PROJECT, [lantern([glass.id])], PERSON)).added;
  assert.ok(row);
  await createAsset(store, PROJECT, { id: "lantern", kind: "prop", prompt: row.prompt, entries: row.entries });
  await linkAssets(store, [{ asset: "lantern", entries: [rope.id] }], AGENT);
  assert.equal((await createProposed(store, PROJECT, row)).proposal.state, "created");

  await linkAssets(store, [{ asset: "lantern", entries: [glass.id, rope.id] }], AGENT);
  assert.deepEqual(
    rowsFor(store, "lantern").map(({ id, entries }) => [id, entries]),
    [[row.id, [glass.id, rope.id]]],
  );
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
