import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { envVar, legacyName, migrateLegacyRoots, currentName, usableRoot } from "../src/compat.ts";

const collect = () => {
  const messages: string[] = [];
  return { messages, warn: (message: string) => messages.push(message) };
};

test("the new variable wins over the old one and says nothing", () => {
  const { messages, warn } = collect();
  const env = { ASSETSMITH_WINS: "new", ASSETGEN_WINS: "old" };
  assert.equal(envVar(env, "WINS", warn), "new");
  assert.deepEqual(messages, []);
});

test("the old variable is the fallback and warns once per variable", () => {
  const { messages, warn } = collect();
  const env = { ASSETGEN_FALLBACK: "old" };
  assert.equal(envVar(env, "FALLBACK", warn), "old");
  assert.equal(envVar(env, "FALLBACK", warn), "old");
  assert.deepEqual(messages, ["ASSETGEN_FALLBACK is deprecated, use ASSETSMITH_FALLBACK"]);
});

test("an empty new variable falls back to the old one and neither set gives undefined", () => {
  const { warn } = collect();
  assert.equal(envVar({ ASSETSMITH_EMPTY: "", ASSETGEN_EMPTY: "old" }, "EMPTY", warn), "old");
  assert.equal(envVar({}, "NOTHING", warn), undefined);
});

test("a new name has its old spelling", () => {
  assert.equal(legacyName("assetsmith.dev/project"), "assetgen.dev/project");
  assert.equal(legacyName("assetsmith.stage.running"), "assetgen.stage.running");
  assert.equal(legacyName("X-Assetsmith-Fleet"), "X-Assetgen-Fleet");
  assert.equal(legacyName("ASSETSMITH_STORE"), "ASSETGEN_STORE");
});

test("an old name has its current spelling", () => {
  assert.equal(currentName("assetgen.stage.running"), "assetsmith.stage.running");
  assert.equal(currentName("assetsmith.stage.running"), "assetsmith.stage.running");
});

const home = () => {
  const root = mkdtempSync(join(tmpdir(), "assetsmith-compat-"));
  return {
    root,
    env: { HOME: root, XDG_CONFIG_HOME: join(root, ".config"), XDG_STATE_HOME: join(root, ".local", "state") },
  };
};

const oldConfig = (root: string) => {
  const old = join(root, ".config", "assetgen");
  mkdirSync(join(old, "profiles"), { recursive: true });
  writeFileSync(join(old, "dashboard.json"), '{"title":"x"}');
  writeFileSync(join(old, "profiles", "p.toml"), "a = 1");
  chmodSync(join(old, "dashboard.json"), 0o600);
  symlinkSync("/somewhere/else", join(old, "link"));
  return old;
};

test("an old config root is copied once, modes and symlinks kept, the old one untouched", () => {
  const { root, env } = home();
  const old = oldConfig(root);
  const { messages, warn } = collect();
  migrateLegacyRoots(env, warn);
  const created = join(root, ".config", "assetsmith");
  assert.equal(readFileSync(join(created, "dashboard.json"), "utf8"), '{"title":"x"}');
  assert.equal(readFileSync(join(created, "profiles", "p.toml"), "utf8"), "a = 1");
  assert.equal(statSync(join(created, "dashboard.json")).mode & 0o777, 0o600);
  assert.ok(lstatSync(join(created, "link")).isSymbolicLink());
  assert.equal(readlinkSync(join(created, "link")), "/somewhere/else");
  assert.ok(existsSync(join(created, ".migrated-from-assetgen")));
  assert.ok(existsSync(join(old, "dashboard.json")));
  assert.ok(!existsSync(join(old, ".migrated-from-assetgen")));
  assert.equal(messages.length, 1);
});

test("a new config root that exists is used as it is", () => {
  const { root, env } = home();
  oldConfig(root);
  const created = join(root, ".config", "assetsmith");
  mkdirSync(created, { recursive: true });
  writeFileSync(join(created, "dashboard.json"), "new");
  migrateLegacyRoots(env, collect().warn);
  assert.equal(readFileSync(join(created, "dashboard.json"), "utf8"), "new");
  assert.ok(!existsSync(join(created, ".migrated-from-assetgen")));
});

test("the state root is migrated too and the data root is never copied", () => {
  const { root, env } = home();
  const state = join(root, ".local", "state", "assetgen");
  const share = join(root, ".local", "share", "assetgen");
  mkdirSync(state, { recursive: true });
  mkdirSync(share, { recursive: true });
  writeFileSync(join(state, "s.json"), "{}");
  migrateLegacyRoots(env, collect().warn);
  assert.ok(existsSync(join(root, ".local", "state", "assetsmith", "s.json")));
  assert.ok(!existsSync(join(root, ".local", "share", "assetsmith")));
});

test("no old root means nothing is created", () => {
  const { root, env } = home();
  migrateLegacyRoots(env, collect().warn);
  assert.ok(!existsSync(join(root, ".config", "assetsmith")));
});

test("a folder that only the old name holds is used with a warning", () => {
  const { root } = home();
  const old = join(root, "cache", "assetgen");
  mkdirSync(old, { recursive: true });
  const { messages, warn } = collect();
  assert.equal(usableRoot(join(root, "cache", "assetsmith"), warn), old);
  assert.equal(messages.length, 1);
  mkdirSync(join(root, "cache", "assetsmith"));
  assert.equal(usableRoot(join(root, "cache", "assetsmith"), warn), join(root, "cache", "assetsmith"));
  assert.equal(usableRoot(join(root, "none", "assetsmith"), warn), join(root, "none", "assetsmith"));
});

const DEAD_PID = 2 ** 22 + 12345;

test("a staging folder of a process that is gone is removed and one of a live process is kept", () => {
  const { root, env } = home();
  const config = join(root, ".config");
  mkdirSync(config, { recursive: true });
  const dead = join(config, `.assetsmith.migrating-${DEAD_PID}`);
  const alive = join(config, `.assetsmith.migrating-${process.pid}`);
  mkdirSync(dead);
  mkdirSync(alive);
  migrateLegacyRoots(env, collect().warn);
  assert.ok(!existsSync(dead));
  assert.ok(existsSync(alive));
});

test("a staging name that is not a pid is skipped without a crash", () => {
  const { root, env } = home();
  const config = join(root, ".config");
  mkdirSync(config, { recursive: true });
  const names = ["9".repeat(400), "1e3", "0x10", "-5", "0", "4194305", "\u00b2", "\u0663"];
  for (const suffix of names) mkdirSync(join(config, `.assetsmith.migrating-${suffix}`));
  assert.doesNotThrow(() => migrateLegacyRoots(env, collect().warn));
  for (const suffix of names) assert.ok(existsSync(join(config, `.assetsmith.migrating-${suffix}`)), suffix);
});

test("a staging entry that vanishes while the folder is listed does not stop the start", () => {
  const { root, env } = home();
  const config = join(root, ".config");
  mkdirSync(config, { recursive: true });
  symlinkSync(join(root, "nowhere"), join(config, `.assetsmith.migrating-${DEAD_PID}`));
  writeFileSync(join(config, ".assetsmith.migrating-notapid"), "");
  assert.doesNotThrow(() => migrateLegacyRoots(env, collect().warn, () => [`.assetsmith.migrating-${DEAD_PID + 1}`]));
});

test("an old root that is a symlink is copied as a link and never followed", () => {
  const { root, env } = home();
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "big.bin"), "data");
  mkdirSync(join(root, ".config"), { recursive: true });
  symlinkSync(elsewhere, join(root, ".config", "assetgen"));
  migrateLegacyRoots(env, collect().warn);
  const created = join(root, ".config", "assetsmith");
  assert.ok(lstatSync(created).isSymbolicLink());
  assert.equal(readlinkSync(created), elsewhere);
  assert.ok(!existsSync(join(elsewhere, ".migrated-from-assetgen")));
});
