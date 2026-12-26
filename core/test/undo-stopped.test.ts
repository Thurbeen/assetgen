import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { approveListed, listToApprove, undoApprovals } from "../src/approve-list.ts";
import { useBulkRoot } from "../src/bulk.ts";
import { readReviews } from "../src/runner/review-log.ts";
import { Refusal } from "../src/runner/queue.ts";
import { sha256OfFileSync } from "../src/runner/file-hash.ts";
import { addBatch, batch, cli, makeWorld, stage } from "./runner/support.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "undo-stopped-"));

const BY = "owner, through session chat";
const ASSETS = ["anvil", "kettle", "lantern"];
const pictureOf = (asset: string) => `${asset}/concept/r1/one.png`;

const world = makeWorld();
const added = addBatch(
  world,
  batch(world, "b1", ASSETS, [stage("concept", { gate: "owner", params: { files: ["one.png"] } })]),
);
assert.equal(added.code, 0, added.stderr);
cli(world, "run");
const approvedBulk = mkdtempSync(join(tmpdir(), "undo-stopped-bulk-"));
for (const path of ASSETS.map(pictureOf)) {
  mkdirSync(dirname(join(approvedBulk, path)), { recursive: true });
  renameSync(join(world.store, path), join(approvedBulk, path));
}
useBulkRoot(world.store, approvedBulk);
const hashes = new Map(ASSETS.map((asset) => [asset, sha256OfFileSync(join(approvedBulk, pictureOf(asset)))]));
const listed = listToApprove(world.store, { assets: ASSETS }, () => {}).listed;
const { call } = approveListed(world.store, { assets: ASSETS }, listed, { words: "yes, these", by: BY }, () => {});

function approvedStore() {
  const folder = mkdtempSync(join(tmpdir(), "undo-stopped-copy-"));
  const [store, bulk] = [join(folder, "store"), join(folder, "bulk")];
  cpSync(world.store, store, { recursive: true, preserveTimestamps: true });
  cpSync(approvedBulk, bulk, { recursive: true });
  useBulkRoot(store, bulk);
  return { folder, store, bulk };
}

const isThePicture = (path: string, asset: string) => existsSync(path) && sha256OfFileSync(path) === hashes.get(asset);
const copiesIn = (store: string) => ASSETS.filter((asset) => isThePicture(join(store, pictureOf(asset)), asset));
const movedAsideIn = (store: string) =>
  ASSETS.filter((asset) => readdirSync(dirname(join(store, pictureOf(asset)))).some((name) => name !== "one.png"));

function undoIn(store: string, what: string, nth: number, bulk: string) {
  const script = join(import.meta.dirname, "undo-stopped.ts");
  const { signal, stdout, stderr } = spawnSync(process.execPath, [script, store, call, BY, what, `${nth}`, bulk], {
    encoding: "utf8",
  });
  return {
    signal,
    stderr,
    said: stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

function undoAgain(store: string) {
  try {
    return undoApprovals(store, call, BY);
  } catch (error) {
    assert.ok(error instanceof Refusal, String(error));
    return undefined;
  }
}

function assertItIsFinishedBy(store: string, bulk: string, when: string) {
  undoAgain(store);
  assert.deepEqual([copiesIn(store), movedAsideIn(store)], [[], []], when);
  assert.deepEqual(
    readReviews(store).filter((review) => review.call === call),
    [],
    when,
  );
  assert.deepEqual(copiesIn(bulk), ASSETS, when);
}

const countChangesOfAnUndo = () => {
  const { folder, store, bulk } = approvedStore();
  const { said, stderr } = undoIn(store, "count", 0, bulk);
  rmSync(folder, { recursive: true });
  assert.equal(said[0]?.undone.copies_removed.length, ASSETS.length, stderr);
  return said[0].changes as number;
};

const changes = countChangesOfAnUndo();

test("an undo killed before any of its changes loses no picture, and the same undo finishes it, also after the bulk folder was away", () => {
  for (let nth = 1; nth <= changes; nth++) {
    const { folder, store, bulk } = approvedStore();
    const when = `killed before change ${nth}`;
    assert.equal(undoIn(store, "kill", nth, bulk).signal, "SIGKILL", when);
    const left = new Set([...copiesIn(store), ...movedAsideIn(store)]);
    assert.deepEqual(copiesIn(bulk), ASSETS, when);
    renameSync(bulk, `${bulk}-away`);
    undoAgain(store);
    assert.deepEqual([copiesIn(store), movedAsideIn(store)], [[...left].toSorted(), []], `${when}, then bulk away`);
    renameSync(`${bulk}-away`, bulk);
    assertItIsFinishedBy(store, bulk, when);
    rmSync(folder, { recursive: true });
  }
});

test("when the bulk folder goes before any change of an undo, no other copy is removed, and the undo names each one that stays", () => {
  for (let nth = 1; nth <= changes; nth++) {
    const { folder, store, bulk } = approvedStore();
    const when = `bulk away before change ${nth}`;
    const { said, stderr } = undoIn(store, "bulk-away", nth, bulk);
    const [{ deleted_until_then }, { undone }] = said;
    assert.ok(undone, `${when}: ${stderr}`);
    const { copies_removed, copies_left } = undone;
    assert.deepEqual(copies_left.map(({ asset }: { asset: string }) => asset).toSorted(), copiesIn(store), when);
    assert.equal(copies_removed.length + copies_left.length, ASSETS.length, when);
    assert.equal(copies_removed.length, deleted_until_then, when);
    assert.deepEqual(movedAsideIn(store), [], when);
    renameSync(`${bulk}-away`, bulk);
    assertItIsFinishedBy(store, bulk, when);
    rmSync(folder, { recursive: true });
  }
});

test("a picture approved again after an undo was killed keeps its copy, and the file that was moved aside goes", () => {
  const { store, bulk } = approvedStore();
  const copy = join(store, pictureOf("lantern"));
  undoIn(store, "count", 0, bulk);
  const again = listToApprove(store, { assets: ["lantern"] }, () => {}).listed;
  approveListed(store, { assets: ["lantern"] }, again, { words: "yes, again", by: BY }, () => {});
  cpSync(copy, `${copy}.being-removed`);
  undoAgain(store);
  assert.deepEqual([copiesIn(store), movedAsideIn(store)], [["lantern"], []]);
  assert.ok(readFileSync(copy).length > 0);
});
