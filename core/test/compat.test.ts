import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cacheRoot, configRoot, currentName, envVar, legacyName, usableRoot } from "../src/compat.ts";

const collect = () => {
  const messages: string[] = [];
  return { messages, warn: (message: string) => messages.push(message) };
};

const LEGACY_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "legacy-cli.ts");

test("the new variable wins over the old one and says nothing", () => {
  const { messages, warn } = collect();
  assert.equal(envVar({ THURCAST_WINS: "new", ASSETSMITH_WINS: "old" }, "WINS", warn), "new");
  assert.deepEqual(messages, []);
});

test("the old variable is the fallback and warns once", () => {
  const { messages, warn } = collect();
  const env = { ASSETSMITH_FALLBACK: "old" };
  assert.equal(envVar(env, "FALLBACK", warn), "old");
  assert.equal(envVar(env, "FALLBACK", warn), "old");
  assert.deepEqual(messages, ["ASSETSMITH_FALLBACK is deprecated, use THURCAST_FALLBACK"]);
});

test("an empty new variable falls back to the old one", () => {
  assert.equal(
    envVar({ THURCAST_EMPTY: "", ASSETSMITH_EMPTY: "old" }, "EMPTY", () => {}),
    "old",
  );
});

test("a variable under the name before that is no longer read", () => {
  assert.equal(
    envVar({ ASSETGEN_GONE: "older" }, "GONE", () => {}),
    undefined,
  );
});

test("names map between the current and the previous release", () => {
  assert.equal(legacyName("thurcast.dev/project"), "assetsmith.dev/project");
  assert.equal(legacyName("X-Thurcast-Fleet"), "X-Assetsmith-Fleet");
  assert.equal(legacyName("THURCAST_STORE"), "ASSETSMITH_STORE");
  assert.equal(currentName("assetsmith.stage.running"), "thurcast.stage.running");
  assert.equal(currentName("assetgen.stage.running"), "thurcast.stage.running");
  assert.equal(currentName("thurcast.stage.running"), "thurcast.stage.running");
});

test("a missing folder falls back to the previous release's folder with one warning, and is never created", () => {
  const root = mkdtempSync(join(tmpdir(), "thurcast-compat-"));
  const old = join(root, "cache", "assetsmith");
  mkdirSync(old, { recursive: true });
  const { messages, warn } = collect();
  assert.equal(usableRoot(join(root, "cache", "thurcast"), warn), old);
  assert.equal(usableRoot(join(root, "cache", "thurcast"), warn), old);
  assert.equal(messages.length, 1);
  assert.match(messages[0] ?? "", /assetsmith is deprecated, move it to .*thurcast/);
  assert.deepEqual(readdirSync(join(root, "cache")), ["assetsmith"]);
});

test("the current folder wins when it exists, and a fresh machine gets the current folder", () => {
  const root = mkdtempSync(join(tmpdir(), "thurcast-compat-"));
  mkdirSync(join(root, "cache", "assetsmith"), { recursive: true });
  mkdirSync(join(root, "cache", "thurcast"));
  assert.equal(
    usableRoot(join(root, "cache", "thurcast"), () => {}),
    join(root, "cache", "thurcast"),
  );
  assert.equal(
    usableRoot(join(root, "none", "thurcast"), () => {}),
    join(root, "none", "thurcast"),
  );
});

test("the config and cache folders follow XDG and the name setting", () => {
  const root = mkdtempSync(join(tmpdir(), "thurcast-compat-"));
  const env = { HOME: root };
  assert.equal(configRoot(env), join(root, ".config", "thurcast"));
  assert.equal(cacheRoot(env), join(root, ".cache", "thurcast"));
  assert.equal(configRoot({ HOME: root, XDG_CONFIG_HOME: join(root, "xdg") }), join(root, "xdg", "thurcast"));
});

test("the old command prints one notice and runs the same CLI", () => {
  const result = spawnSync(process.execPath, [LEGACY_CLI, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "thurcast: assetsmith is deprecated, use thurcast\n");
  assert.match(result.stdout, /^usage: /);
});
