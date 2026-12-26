import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { mock, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage } from "../../core/test/runner/support.ts";
import { status } from "../src/status.ts";
import { configOf } from "./replaced-store.ts";

const ASSETS = ["anvil", "barrel", "lantern"];

function manifestReadsDuring(work: () => void): number {
  const reads = mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    work();
    return reads.mock.calls.filter(({ arguments: [path] }) => basename(String(path)) === "manifest.json").length;
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
}

test("one status reads each asset once, whatever it lists", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "props-1", ASSETS, [stage("concept", { gate: "owner" })])).code, 0);
  assert.equal(cli(world, "run").code, 0);
  const reads = manifestReadsDuring(() => assert.equal(status(configOf(world)).waiting.length, ASSETS.length));
  assert.equal(reads, ASSETS.length);
});
