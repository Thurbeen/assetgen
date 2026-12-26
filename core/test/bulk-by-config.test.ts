import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bulkRootOf, fileIn, placeOf, useBulkRoot } from "../src/bulk.ts";

const PICTURE = "lantern/concept/r1/one.png";
const folder = mkdtempSync(join(tmpdir(), "bulk-by-config-"));
const configFile = join(folder, "dashboard.json");
process.env.THURCAST_DASHBOARD_CONFIG = configFile;
process.env.BULK_ROOT = join(folder, "of-another-store");

let stores = 0;
function aStore() {
  const store = join(folder, `store-${++stores}`);
  const bulk = join(folder, `bulk-${stores}`);
  mkdirSync(store);
  mkdirSync(join(bulk, "lantern/concept/r1"), { recursive: true });
  writeFileSync(join(bulk, PICTURE), "lantern");
  return { store, bulk };
}
const configure = (config: object | string) =>
  writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));

test("a reader that names no bulk folder finds the one that the config gives this store", () => {
  const { store, bulk } = aStore();
  configure({ projects: [{ id: "props", store, bulk }] });
  assert.deepEqual([placeOf(store, PICTURE), fileIn(store, PICTURE)], ["bulk", join(bulk, PICTURE)]);
  const single = aStore();
  configure({ store: single.store, bulk: single.bulk });
  assert.equal(placeOf(single.store, PICTURE), "bulk");
});

test("a bulk folder that is given, or given as none, counts before the config", () => {
  const [none, other] = [aStore(), aStore()];
  configure({ projects: [none, other].map(({ store, bulk }, at) => ({ id: `p${at}`, store, bulk })) });
  useBulkRoot(none.store, undefined);
  useBulkRoot(other.store, none.bulk);
  assert.deepEqual([none.store, other.store].map(bulkRootOf), [undefined, none.bulk]);
});

test("a store that the config does not name gets no bulk folder, so nothing is written into that of another", () => {
  const [known, copy] = [aStore(), aStore()];
  configure({ projects: [{ id: "props", store: known.store, bulk: known.bulk }] });
  assert.equal(bulkRootOf(copy.store), undefined);
  const withoutAStore = aStore();
  configure({ bulk: known.bulk, bulk_root: known.bulk });
  assert.equal(bulkRootOf(withoutAStore.store), undefined);
});

test("a config that cannot be read is said, and no file is called missing", () => {
  const { store } = aStore();
  configure("{");
  assert.throws(() => placeOf(store, PICTURE), /the projects config .* cannot be read/);
});
