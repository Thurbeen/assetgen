import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeStore } from "./fixture-store.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

function verify(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, [CLI, "verify", ...args], { encoding: "utf8", env: { ...process.env, ASSETGEN_STORE: "", ...env } });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

function flipFirstByte(path: string) {
  const bytes = readFileSync(path);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  writeFileSync(path, bytes);
}

function everyPath(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((p) => join(dir, p));
}

test("verify exits zero on an untouched store and counts what it checked", () => {
  const store = makeStore();
  const run = verify(["--store", store, "--json"]);
  assert.equal(run.code, 0, run.stderr + run.stdout);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(
    { ok: report.ok, assets: report.assets, files: report.files, matched: report.matched, mismatched: report.mismatched, missing: report.missing, invalid: report.invalid },
    { ok: true, assets: 2, files: 3, matched: 3, mismatched: [], missing: [], invalid: [] },
  );
});

test("verify exits non-zero and names the file when one byte changed", () => {
  const store = makeStore();
  flipFirstByte(join(store, "hero", "views", "full", "concept_back.png"));
  const text = verify(["--store", store]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /mismatch\s+hero\/views\/full\/concept_back\.png/);
  const report = JSON.parse(verify(["--store", store, "--json"]).stdout);
  assert.equal(report.ok, false);
  assert.equal(report.mismatched.length, 1);
  assert.deepEqual(
    { asset: report.mismatched[0].asset, round: report.mismatched[0].round, stage: report.mismatched[0].stage, file: report.mismatched[0].file },
    { asset: "hero", round: "full", stage: "views", file: "views/full/concept_back.png" },
  );
  assert.notEqual(report.mismatched[0].actual, report.mismatched[0].expected);
});

test("verify exits non-zero and names a file the manifest lists but the store lacks", () => {
  const store = makeStore();
  rmSync(join(store, "crate", "concept", "r1", "concept.png"));
  const text = verify(["--store", store]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /missing\s+crate\/concept\/r1\/concept\.png/);
  const report = JSON.parse(verify(["--store", store, "--json"]).stdout);
  assert.deepEqual(report.missing.map((m: { asset: string; file: string }) => [m.asset, m.file]), [["crate", "concept/r1/concept.png"]]);
});

test("verify exits non-zero and names the field when a manifest breaks the contract", () => {
  const store = makeStore();
  const path = join(store, "hero", "manifest.json");
  writeFileSync(path, readFileSync(path, "utf8").replace(/"files": \{[^}]*\}/, '"files": ["concept/full/concept.png"]'));
  const run = verify(["--store", store]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /invalid\s+hero\/manifest\.json.*\/rounds\/full\/stages\/concept\/files/);
});

test("verify takes the store from ASSETGEN_STORE and refuses to run without one", () => {
  const store = makeStore();
  assert.equal(verify([], { ASSETGEN_STORE: store }).code, 0);
  const none = verify([]);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /--store/);
});

test("verify changes nothing in the store and runs on one it cannot write to", () => {
  const store = makeStore();
  const paths = everyPath(store);
  const before = paths.map((p) => [p, statSync(p).mtimeMs, statSync(p).size]);
  for (const p of [store, ...paths]) chmodSync(p, statSync(p).isDirectory() ? 0o555 : 0o444);
  try {
    assert.equal(verify(["--store", store]).code, 0);
    assert.deepEqual(everyPath(store), paths);
    assert.deepEqual(paths.map((p) => [p, statSync(p).mtimeMs, statSync(p).size]), before);
  } finally {
    for (const p of [store, ...paths]) if (statSync(p).isDirectory()) chmodSync(p, 0o755);
  }
});
