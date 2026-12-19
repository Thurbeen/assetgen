import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { VerifyReport } from "../src/verify.ts";
import { makeStore, makeTempDir } from "./fixture-store.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

function verify(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync(process.execPath, [CLI, "verify", ...args], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 2 ** 28,
    env: { ...process.env, ASSETSMITH_STORE: "", ...env },
  });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

const reportOf = (args: string[]): VerifyReport => JSON.parse(verify([...args, "--json"]).stdout);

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
  assert.deepEqual(JSON.parse(run.stdout), {
    ok: true,
    store,
    assets: 2,
    files: 3,
    matched: 3,
    mismatched: [],
    missing: [],
    unreadable: [],
    invalid: [],
  });
});

test("verify exits non-zero and names the file when one byte changed", () => {
  const store = makeStore();
  flipFirstByte(join(store, "hero", "views", "full", "concept_back.png"));
  const text = verify(["--store", store]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /mismatch\s+hero\/views\/full\/concept_back\.png/);
  const report = reportOf(["--store", store]);
  assert.equal(report.ok, false);
  const [mismatch, ...others] = report.mismatched;
  assert.deepEqual(others, []);
  assert.deepEqual(
    [mismatch?.asset, mismatch?.round, mismatch?.stage, mismatch?.file],
    ["hero", "full", "views", "views/full/concept_back.png"],
  );
  assert.notEqual(mismatch?.actual, mismatch?.expected);
});

test("verify exits non-zero and names a file the manifest lists but the store lacks", () => {
  const store = makeStore();
  rmSync(join(store, "crate", "concept", "r1", "concept.png"));
  const text = verify(["--store", store]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /missing\s+crate\/concept\/r1\/concept\.png/);
  assert.deepEqual(
    reportOf(["--store", store]).missing.map((m) => [m.asset, m.file]),
    [["crate", "concept/r1/concept.png"]],
  );
});

test("verify exits non-zero and names the field when a manifest breaks the contract", () => {
  const store = makeStore();
  const path = join(store, "hero", "manifest.json");
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(/"files": \{[^}]*\}/, '"files": ["concept/full/concept.png"]'),
  );
  const run = verify(["--store", store]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /invalid\s+\S*hero\/manifest\.json: \/rounds\/full\/stages\/concept\/files /);
});

test("verify takes the store from ASSETSMITH_STORE and refuses to run without one", () => {
  const store = makeStore();
  assert.equal(verify([], { ASSETSMITH_STORE: store }).code, 0);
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
    assert.deepEqual(
      paths.map((p) => [p, statSync(p).mtimeMs, statSync(p).size]),
      before,
    );
  } finally {
    for (const p of [store, ...paths]) if (statSync(p).isDirectory()) chmodSync(p, 0o755);
  }
});

test("verify lists a named file it cannot read and still reports every other problem", () => {
  const store = makeStore();
  const named = join(store, "crate", "concept", "r1", "concept.png");
  rmSync(named);
  mkdirSync(named);
  flipFirstByte(join(store, "hero", "views", "full", "concept_back.png"));
  const run = verify(["--store", store]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /unreadable\s+crate\/concept\/r1\/concept\.png.*not a regular file/);
  assert.match(run.stdout, /mismatch\s+hero\/views\/full\/concept_back\.png/);
  const report = reportOf(["--store", store]);
  assert.deepEqual([report.unreadable.length, report.mismatched.length, report.matched], [1, 1, 1]);
});

test("verify counts a named file as missing when a folder on its path is a file", () => {
  const store = makeStore();
  rmSync(join(store, "crate", "concept", "r1"), { recursive: true });
  writeFileSync(join(store, "crate", "concept", "r1"), "not a folder");
  assert.deepEqual(
    reportOf(["--store", store]).missing.map((m) => m.file),
    ["concept/r1/concept.png"],
  );
});

test("verify refuses a named file that a link takes outside its asset folder", () => {
  const store = makeStore();
  const outside = makeTempDir();
  renameSync(join(store, "crate", "concept"), join(outside, "concept"));
  symlinkSync(join(outside, "concept"), join(store, "crate", "concept"));
  const run = verify(["--store", store]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /unreadable\s+crate\/concept\/r1\/concept\.png.*outside/);
});

test("verify checks an asset folder that is a link", () => {
  const store = makeStore();
  const elsewhere = makeTempDir();
  renameSync(join(store, "crate"), join(elsewhere, "crate"));
  symlinkSync(join(elsewhere, "crate"), join(store, "crate"));
  const report = reportOf(["--store", store]);
  assert.deepEqual([report.ok, report.assets, report.matched], [true, 2, 3]);
});

test("verify exits non-zero on a folder that holds no manifest", () => {
  const store = makeStore();
  const run = verify(["--store", join(store, "_pipeline")]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /no manifest/);
});

test("verify reports an asset whose manifest it cannot reach instead of skipping it", () => {
  const store = makeStore();
  chmodSync(join(store, "crate"), 0o000);
  try {
    const run = verify(["--store", store]);
    assert.equal(run.code, 1);
    assert.match(run.stdout, /invalid\s+\S*crate\/manifest\.json: .*EACCES/);
  } finally {
    chmodSync(join(store, "crate"), 0o755);
  }
  rmSync(join(store, "hero", "manifest.json"));
  symlinkSync(join(store, "hero", "gone.json"), join(store, "hero", "manifest.json"));
  const dangling = verify(["--store", store]);
  assert.equal(dangling.code, 1);
  assert.match(dangling.stdout, /invalid\s+\S*hero\/manifest\.json/);
});

test("verify lists a named path that is not a regular file without waiting on it", () => {
  const store = makeStore();
  const named = join(store, "crate", "concept", "r1", "concept.png");
  rmSync(named);
  execFileSync("mkfifo", [named]);
  const run = verify(["--store", store]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /unreadable\s+crate\/concept\/r1\/concept\.png.*not a regular file/);
});

test("verify refuses a store folder it cannot list", () => {
  const store = makeStore();
  chmodSync(store, 0o000);
  try {
    const run = verify(["--store", store, "--json"]);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /cannot be read: EACCES/);
  } finally {
    chmodSync(store, 0o755);
  }
});

test("verify reports a manifest that is not a regular file without waiting on it", () => {
  const store = makeStore();
  rmSync(join(store, "crate", "manifest.json"));
  execFileSync("mkfifo", [join(store, "crate", "manifest.json")]);
  const run = verify(["--store", store]);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /invalid\s+\S*crate\/manifest\.json: .*not a regular file/);
});

function verifyBreaking(preload: string, args: string[]) {
  const run = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, CLI, "verify", ...args],
    { encoding: "utf8", timeout: 20_000, env: { ...process.env, ASSETSMITH_STORE: "" } },
  );
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}

test("verify exits 3 and prints the error when it crashes, unlike a failed verification", () => {
  const store = makeStore();
  const run = verifyBreaking('console.log = () => { throw new Error("injected crash"); };', [
    "--store",
    store,
    "--json",
  ]);
  assert.equal(run.code, 3, run.stderr);
  assert.match(run.stderr, /injected crash/);
});

test("verify treats a coded error from anything but listing the store as a crash", () => {
  const store = makeStore();
  const run = verifyBreaking(
    'Array.prototype.sort = function () { throw Object.assign(new Error("injected"), { code: "EIO" }); };',
    ["--store", store],
  );
  assert.equal(run.code, 3, run.stderr);
  assert.doesNotMatch(run.stderr, /cannot be read/);
});

test("verify completes on a manifest that names more files than a call can take as arguments", () => {
  const store = makeStore();
  const path = join(store, "hero", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const files = Object.fromEntries(Array.from({ length: 150_000 }, (_, n) => [`absent/${n}.png`, "0".repeat(64)]));
  manifest.rounds.full.stages.concept.files = files;
  writeFileSync(path, JSON.stringify(manifest));
  const run = verify(["--store", store]);
  assert.equal(run.code, 1, run.stderr);
  assert.match(
    run.stdout.trimEnd().split("\n").at(-1) ?? "",
    /^FAILED: 2 assets, \d+ files named, \d+ match, 0 mismatched, 150000 missing/,
  );
});
