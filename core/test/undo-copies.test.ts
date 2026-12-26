import assert from "node:assert/strict";
import fs, {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { approveListed, listToApprove, undoApprovals } from "../src/approve-list.ts";
import { fileIn, useBulkRoot } from "../src/bulk.ts";
import { recordReview } from "../src/runner/reviews.ts";
import { justBeforeLock } from "./just-before-lock.ts";
import { addBatch, batch, cli, makeWorld, stage } from "./runner/support.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "undo-copies-"));

const BY = "owner, through session chat";
const pictureOf = (asset: string) => `${asset}/concept/r1/one.png`;

function storeWithABulkFolder(assets: string[]) {
  const world = makeWorld();
  const picture = stage("concept", { gate: "owner", params: { files: ["one.png"] } });
  const { code, stderr } = addBatch(world, batch(world, "b1", assets, [picture]));
  assert.equal(code, 0, stderr);
  cli(world, "run");
  const { store } = world;
  const bulk = mkdtempSync(join(tmpdir(), "undo-copies-bulk-"));
  for (const path of assets.map(pictureOf)) {
    mkdirSync(dirname(join(bulk, path)), { recursive: true });
    cpSync(join(store, path), join(bulk, path));
    rmSync(join(store, path));
  }
  useBulkRoot(store, bulk);
  return { store, bulk, isCopied: (asset: string) => existsSync(join(store, pictureOf(asset))) };
}

function approve(store: string, ...assets: string[]) {
  const { listed } = listToApprove(store, { assets }, () => {});
  return approveListed(store, { assets }, listed, { words: "yes, these", by: BY }, () => {});
}

const undo = (store: string, call: string) => undoApprovals(store, call, BY);

test("an undo takes the pictures that its approval copied out of the project folder, and they still show", () => {
  const { store, bulk, isCopied } = storeWithABulkFolder(["lantern", "anvil", "kettle"]);
  const { call } = approve(store, "lantern", "anvil");
  approve(store, "kettle");
  assert.deepEqual(["lantern", "anvil", "kettle"].map(isCopied), [true, true, true]);
  const { withdrawn, copies_removed, copies_left } = undo(store, call);
  assert.equal(withdrawn.length, 2);
  assert.deepEqual(copies_removed.toSorted(), ["anvil", "lantern"].map(pictureOf));
  assert.deepEqual(copies_left, []);
  assert.deepEqual(["lantern", "anvil", "kettle"].map(isCopied), [false, false, true]);
  assert.equal(fileIn(store, pictureOf("lantern")), join(bulk, pictureOf("lantern")));
});

test("a picture that was in the project folder before the approval stays", () => {
  const { store, bulk, isCopied } = storeWithABulkFolder(["lantern"]);
  cpSync(join(bulk, pictureOf("lantern")), join(store, pictureOf("lantern")));
  const { copies_removed } = undo(store, approve(store, "lantern").call);
  assert.deepEqual([copies_removed, isCopied("lantern")], [[], true]);
});

test("a copy stays, with the reason, when it is not the same file as the one in the bulk folder", () => {
  const changes: [string, (at: { store: string; bulk: string }, path: string) => void, RegExp][] = [
    ["lantern", ({ store }, path) => writeFileSync(join(store, path), "edited by hand"), /it was changed/],
    ["anvil", ({ bulk }, path) => rmSync(join(bulk, path)), /the bulk folder does not have the same file now/],
    [
      "kettle",
      ({ bulk }, path) => writeFileSync(join(bulk, path), "drawn over"),
      /the bulk folder does not have the same file now/,
    ],
  ];
  for (const [asset, change, why] of changes) {
    const at = storeWithABulkFolder([asset]);
    const { call } = approve(at.store, asset);
    change(at, pictureOf(asset));
    const { withdrawn, copies_removed, copies_left } = undo(at.store, call);
    assert.deepEqual([withdrawn, copies_removed, at.isCopied(asset)], [[{ asset }], [], true]);
    assert.match(copies_left[0]?.reason ?? "", why);
  }
});

test("without its bulk folder an undo removes nothing", () => {
  const { store, isCopied } = storeWithABulkFolder(["lantern"]);
  const { call } = approve(store, "lantern");
  useBulkRoot(store, undefined);
  const { copies_removed, copies_left } = undo(store, call);
  assert.deepEqual([copies_removed, isCopied("lantern")], [[], true]);
  assert.match(copies_left[0]?.reason ?? "", /no bulk folder is given/);
});

test("a picture approved again before its copy is removed keeps the copy", () => {
  const { store, isCopied } = storeWithABulkFolder(["lantern"]);
  const { call } = approve(store, "lantern");
  const again = {
    asset: "lantern",
    round: "r1",
    stage: "concept",
    decision: "approved",
    comment: "",
    by: "owner",
  } as const;
  const { copies_removed, copies_left } = justBeforeLock(
    3,
    () => recordReview(store, again),
    () => undo(store, call),
  );
  assert.deepEqual([copies_removed, isCopied("lantern")], [[], true]);
  assert.match(copies_left[0]?.reason ?? "", /it is approved again/);
});

test("the only file is never removed when both folders lead to it", () => {
  type At = { store: string; bulk: string };
  const [folder, picture] = ["lantern", pictureOf("lantern")];
  const sameFile: Record<string, (at: At) => void> = {
    "the bulk folder is the store": ({ store }) => useBulkRoot(store, store),
    "the bulk folder is a link to the store": ({ store, bulk }) => {
      rmSync(bulk, { recursive: true });
      symlinkSync(store, bulk);
    },
    "the asset's bulk folder is a link to the store": ({ store, bulk }) => {
      rmSync(join(bulk, folder), { recursive: true });
      symlinkSync(join(store, folder), join(bulk, folder));
    },
    "the bulk file is a link to the copy": ({ store, bulk }) => {
      rmSync(join(bulk, picture));
      symlinkSync(join(store, picture), join(bulk, picture));
    },
    "the asset's store folder is a link to the bulk folder": ({ store, bulk }) => {
      cpSync(join(store, folder, "manifest.json"), join(bulk, folder, "manifest.json"));
      rmSync(join(store, folder), { recursive: true });
      symlinkSync(join(bulk, folder), join(store, folder));
    },
  };
  for (const [how, link] of Object.entries(sameFile)) {
    const { store, bulk } = storeWithABulkFolder(["lantern"]);
    const { call } = approve(store, "lantern");
    link({ store, bulk });
    const { copies_removed, copies_left } = undo(store, call);
    assert.deepEqual([copies_removed, existsSync(join(store, picture))], [[], true], how);
    assert.match(copies_left[0]?.reason ?? "", /both folders lead to this one file/, how);
  }
});

test("the same undo again removes the copies that the first one had to leave", () => {
  const { store, bulk, isCopied } = storeWithABulkFolder(["lantern"]);
  const { call } = approve(store, "lantern");
  renameSync(bulk, `${bulk}-away`);
  assert.deepEqual([undo(store, call).copies_removed, isCopied("lantern")], [[], true]);
  const { refused, copies_left } = undo(store, call);
  assert.deepEqual([refused, copies_left.length], [undefined, 1]);
  assert.match(copies_left[0]?.reason ?? "", /the bulk folder does not have the same file now/);
  renameSync(`${bulk}-away`, bulk);
  const { withdrawn, copies_removed } = undo(store, call);
  assert.deepEqual([withdrawn, copies_removed, isCopied("lantern")], [[], [pictureOf("lantern")], false]);
  assert.throws(() => undo(store, call), /was withdrawn already; nothing changed/);
});

test("an undo that removes a copy still says why it cannot withdraw what stands", () => {
  const { store, bulk, isCopied } = storeWithABulkFolder(["lantern", "anvil"]);
  const { call } = approve(store, "lantern", "anvil");
  const notes = join(store, "_pipeline", "review-notes.json");
  const reviews = join(store, "_pipeline", "reviews.json");
  const { entries } = JSON.parse(readFileSync(reviews, "utf8"));
  const kept = JSON.parse(readFileSync(notes, "utf8"));
  const [gone] = entries.filter(({ asset }: { asset: string }) => asset === "anvil");
  const at = new Date().toISOString();
  writeFileSync(
    notes,
    JSON.stringify({
      ...kept,
      notes: kept.notes.map((note: { asset: string }) =>
        note.asset === "anvil" ? { ...note, withdrawn: { at, by: BY, review: gone } } : note,
      ),
    }),
  );
  writeFileSync(reviews, JSON.stringify({ version: 2, entries: entries.filter((entry: object) => entry !== gone) }));
  recordReview(store, {
    asset: "lantern",
    round: "r1",
    stage: "concept",
    decision: "redo",
    comment: "taller",
    by: "owner",
  });
  const { refused, copies_removed } = undo(store, call);
  assert.match(refused ?? "", /lantern has a later decision/);
  assert.deepEqual([copies_removed, isCopied("anvil"), isCopied("lantern")], [[pictureOf("anvil")], false, true]);
  assert.ok(existsSync(join(bulk, pictureOf("anvil"))));
});

test("the write time that a mount shows does not decide: the only file stays, and a second name of it goes", () => {
  const picture = pictureOf("lantern");
  const { statSync } = fs;
  const seenThroughAMount = (bulk: string) =>
    mock.method(fs, "statSync", (path: string, options: object) => {
      const found = statSync(path, options) as { mtimeNs?: bigint } | undefined;
      if (found?.mtimeNs === undefined || !String(path).startsWith(bulk)) return found;
      return Object.assign(found, { mtimeNs: found.mtimeNs - (found.mtimeNs % 1_000_000_000n) });
    });
  const undoneWith = (change: (store: string, bulk: string) => void) => {
    const { store, bulk } = storeWithABulkFolder(["lantern"]);
    const { call } = approve(store, "lantern");
    change(store, bulk);
    const seen = seenThroughAMount(bulk);
    syncBuiltinESMExports();
    try {
      const { copies_removed } = undo(store, call);
      return [copies_removed.length, existsSync(join(store, picture)), existsSync(join(bulk, picture))];
    } finally {
      seen.mock.restore();
      syncBuiltinESMExports();
    }
  };
  const oneFolder = (store: string, bulk: string) => {
    rmSync(bulk, { recursive: true });
    symlinkSync(store, bulk);
  };
  const twoNames = (store: string, bulk: string) => {
    rmSync(join(store, picture));
    linkSync(join(bulk, picture), join(store, picture));
  };
  assert.deepEqual(
    [undoneWith(oneFolder), undoneWith(twoNames)],
    [
      [0, true, true],
      [1, false, true],
    ],
  );
});

test("a copy that a stopped undo had moved aside is found again", () => {
  const { store, isCopied } = storeWithABulkFolder(["lantern"]);
  const { call } = approve(store, "lantern");
  const copy = join(store, pictureOf("lantern"));
  renameSync(copy, `${copy}.being-removed`);
  assert.deepEqual(undo(store, call).copies_removed, [pictureOf("lantern")]);
  assert.deepEqual([isCopied("lantern"), existsSync(`${copy}.being-removed`)], [false, false]);
});

test("a file that could be moved aside but not removed is named where it is, and the same undo finishes", () => {
  const { store, isCopied } = storeWithABulkFolder(["lantern"]);
  const { call } = approve(store, "lantern");
  const { rmSync: remove } = fs;
  const failing = mock.method(fs, "rmSync", (path: string, options: object) => {
    if (path.endsWith(".being-removed")) throw new Error("EIO: i/o error");
    return remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.match(undo(store, call).copies_left[0]?.reason ?? "", /EIO.*one\.png\.being-removed now.*same undo/);
  } finally {
    failing.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(undo(store, call).copies_removed, [pictureOf("lantern")]);
  assert.equal(isCopied("lantern"), false);
});

test("a mount of the project folder that still answers for the moved file does not lose the only file", () => {
  const { store, bulk } = storeWithABulkFolder(["lantern"]);
  const { call } = approve(store, "lantern");
  const copy = join(store, pictureOf("lantern"));
  const original = join(bulk, pictureOf("lantern"));
  const { renameSync: rename } = fs;
  const mounted = mock.method(fs, "renameSync", (from: string, to: string) => {
    rename(from, to);
    if (from === copy) cpSync(to, `${original}.being-removed`);
    if (to === copy) rmSync(`${original}.being-removed`, { force: true });
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(undo(store, call).copies_removed, []);
  } finally {
    mounted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(copy), true);
});

type Bulk = "away" | "present" | "the project folder itself";

test("a file left aside stays when it may be the last one: the copy is a link to it, or one of the two was changed", () => {
  const picture = pictureOf("lantern");
  const afterAnUndoOf = (repair: (copy: string, aside: string) => void, bulkIs: Bulk) => {
    const { store, bulk } = storeWithABulkFolder(["lantern"]);
    const { call } = approve(store, "lantern");
    const copy = join(store, picture);
    const aside = `${copy}.being-removed`;
    renameSync(copy, aside);
    repair(copy, aside);
    const read = () => [copy, aside].map((path) => existsSync(path) && readFileSync(path, "utf8"));
    const before = read();
    if (bulkIs !== "present") renameSync(bulk, `${bulk}-away`);
    if (bulkIs === "the project folder itself") symlinkSync(store, bulk);
    const { copies_removed, copies_left } = undo(store, call);
    assert.deepEqual([copies_removed, read()], [[], before], `${repair.name}, bulk folder ${bulkIs}`);
    assert.match(copies_left[0]?.reason ?? "", /one\.png\.being-removed is beside it/);
  };
  const repairs = {
    link: (copy: string, aside: string) => symlinkSync(aside, copy),
    editedCopy: (copy: string) => writeFileSync(copy, "edited by hand"),
    changedAside: (copy: string, aside: string) => {
      cpSync(aside, copy);
      writeFileSync(aside, "changed since");
    },
  };
  for (const bulkIs of ["away", "present", "the project folder itself"] as const)
    for (const repair of Object.values(repairs)) afterAnUndoOf(repair, bulkIs);
});
