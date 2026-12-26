import assert from "node:assert/strict";
import fs, { mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { approveListed, listToApprove } from "../src/approve-list.ts";
import { addBatch, batch, cli, makeWorld, stage } from "./runner/support.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "approve-reads-"));

const SAID = { words: "yes, these", by: "owner, through session chat" };
const names = (of: string, count: number) => Array.from({ length: count }, (_, n) => `${of}-${n}`);

function storeWith(batches: string[][], toChoose: string[] = []): string {
  const world = makeWorld();
  const picture = stage("concept", { gate: "owner", params: { files: ["one.png"] } });
  const designs = stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } });
  const add = (name: string, assets: string[], step: typeof picture) => {
    const { code, stderr } = addBatch(world, batch(world, name, assets, [step]));
    assert.equal(code, 0, stderr);
  };
  for (const [n, assets] of batches.entries()) add(`batch-${n}`, assets, picture);
  if (toChoose.length) add("designs", toChoose, designs);
  cli(world, "run");
  return world.store;
}

function manifestReads<T>(work: () => T): { result: T; reads: Map<string, number> } {
  const real = fs.readFileSync;
  const reads = new Map<string, number>();
  fs.readFileSync = ((...args: Parameters<typeof real>) => {
    const path = String(args[0]);
    const asset = basename(dirname(path));
    if (basename(path) === "manifest.json") reads.set(asset, (reads.get(asset) ?? 0) + 1);
    return real(...args);
  }) as typeof real;
  syncBuiltinESMExports();
  try {
    return { result: work(), reads };
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
}

const most = (reads: Map<string, number>) => Math.max(0, ...reads.values());

function approving(store: string, assets: string[]) {
  const listing = manifestReads(() => listToApprove(store, { assets }, () => {}));
  const approving = manifestReads(() => approveListed(store, { assets }, listing.result.listed, SAID, () => {}));
  return { listing, approving };
}

test("a manifest is read as often in a large batch as in a small one", () => {
  const [small, large] = [3, 9].map((count) => approving(storeWith([names("lantern", count)]), ["lantern-1"]));
  assert.equal(large?.approving.result.approved.length, 1);
  assert.equal(most(large?.listing.reads ?? new Map()), most(small?.listing.reads ?? new Map()));
  assert.equal(most(large?.approving.reads ?? new Map()), most(small?.approving.reads ?? new Map()));
});

test("approving named assets reads no asset of another batch", () => {
  const store = storeWith([names("lantern", 2), names("anvil", 3)]);
  const { listing, approving: done } = approving(store, ["lantern-0", "lantern-1"]);
  assert.deepEqual(done.result.approved.map(({ asset }) => asset).toSorted(), ["lantern-0", "lantern-1"]);
  for (const { reads } of [listing, done]) assert.deepEqual([...reads.keys()].toSorted(), ["lantern-0", "lantern-1"]);
});

test("an asset that is not approved is read once, not again before the approval is recorded", () => {
  const store = storeWith([names("lantern", 2)], ["anvil-0"]);
  const { listed, needs_a_choice } = listToApprove(store, { assets: [] }, () => {});
  assert.deepEqual(
    needs_a_choice.map(({ asset }) => asset),
    ["anvil-0"],
  );
  const { result, reads } = manifestReads(() => approveListed(store, { assets: [] }, listed, SAID, () => {}));
  assert.equal(result.approved.length, 2);
  assert.equal(reads.get("anvil-0"), 1);
});

test("a broken asset of the same batch stops the approval with its own error, one of another batch does not", () => {
  const store = storeWith([names("lantern", 2), names("anvil", 1)]);
  const { listed } = listToApprove(store, { assets: ["lantern-0"] }, () => {});
  const breakManifest = (asset: string) => writeFileSync(join(store, asset, "manifest.json"), "{");
  breakManifest("anvil-0");
  assert.equal(listToApprove(store, { assets: ["lantern-0"] }, () => {}).approves.length, 1);
  breakManifest("lantern-1");
  assert.throws(() => listToApprove(store, { assets: ["lantern-0"] }, () => {}), /lantern-1.*is not JSON/s);
  assert.throws(
    () => approveListed(store, { assets: ["lantern-0"] }, listed, SAID, () => {}),
    /lantern-1.*is not JSON/s,
  );
});
