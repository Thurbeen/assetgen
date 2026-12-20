import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { bulkRootInConfig } from "../../core/src/bulk.ts";
import { type Lock, runnerLockName, tryLock } from "../../core/src/runner/lock.ts";
import { addToQueue, initStore, writeEntry } from "../../core/src/runner/queue.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");
const SECRET = "s3cret-for-roots";

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function startDashboard(config: string, env: Record<string, string>) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [SERVER, "--config", config, "--host", "127.0.0.1", "--port", String(port)], {
    stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/summary`);
      return { base, server };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("the dashboard never answered");
}

function listing(root: string): Record<string, number> {
  const files: Record<string, number> = {};
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const stats = statSync(path);
      if (stats.isDirectory()) walk(path);
      else files[relative(root, path)] = stats.mtimeMs;
    }
  };
  walk(root);
  return files;
}

type Root = { id: string; store: string; bulk: string | null; bulkFreeBytes?: number; idHint?: string };
type Check = {
  ok: boolean;
  problems: string[];
  freeBytes?: number;
  old: { path: string | null; entries: number };
  new: { path: string; exists: boolean; entries: number };
  needsConfirm: boolean;
};

describe("editing the storage roots from Settings", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let config: string;
  let state: string;

  const store = (id: string) => join(root, "synced", `${id}-store`);
  const post = (project: string, body: unknown) =>
    fetch(`${base}/p/${project}/api/settings/roots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetsmith-fleet": "1", "x-assetsmith-secret": SECRET },
      body: JSON.stringify(body),
    });
  const check = async (project: string, body: object) =>
    (await (await post(project, { ...body, check: true })).json()) as Check;
  const written = () => JSON.parse(readFileSync(config, "utf8"));
  const roots = async () =>
    ((await (await fetch(`${base}/p/lantern/api/settings`)).json()) as { roots: Root[]; bulkRoot: string | null })
      .roots;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-roots-"));
    state = join(root, "state");
    for (const asset of ["moss-lamp", "iron-gate"]) writeJson(join(store("lantern"), asset, "manifest.json"), {});
    writeJson(join(root, "bulk", "lantern", "moss-lamp", "shape", "r1", "model.json"), {});
    mkdirSync(store("ember"), { recursive: true });
    initStore(store("ember"));
    writeJson(join(store("ember"), "copper-bell", "manifest.json"), {});
    writeJson(join(store("fern"), "oak-door", "manifest.json"), {});
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    config = join(root, "config", "assetsmith", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      bulk_root: join(root, "bulk"),
      projects: [
        { id: "lantern", name: "Lantern", store: store("lantern") },
        { id: "ember", name: "Ember", store: store("ember"), bulk: join(root, "ember-bulk") },
        { id: "fern", name: "Fern", store: store("fern") },
      ],
      fleet: {
        command: ["true"],
        access: { secret_file: join(root, "secret") },
        audit: join(root, "audit.jsonl"),
        actions_per_minute: 1000,
      },
    });
    ({ base, server } = await startDashboard(config, { XDG_STATE_HOME: state }));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the state lists each project's bulk folder, its free space and the default bulk root", async () => {
    const res = (await (await fetch(`${base}/p/lantern/api/settings`)).json()) as {
      roots: Root[];
      bulkRoot: string | null;
    };
    assert.equal(res.bulkRoot, join(root, "bulk"));
    assert.equal(res.roots[0]?.bulk, join(root, "bulk", "lantern"));
    assert.equal(typeof res.roots[0]?.bulkFreeBytes, "number");
    assert.equal(res.roots[1]?.bulk, join(root, "ember-bulk"));
  });

  test("a check shows the free space and what is found in the old and the new folder", async () => {
    const result = await check("lantern", { bulk: join(root, "big-disk", "lantern") });
    assert.equal(result.ok, true);
    assert.deepEqual(result.problems, []);
    assert.equal(typeof result.freeBytes, "number");
    assert.deepEqual(result.old, { path: join(root, "bulk", "lantern"), entries: 1 });
    assert.deepEqual(result.new, { path: join(root, "big-disk", "lantern"), exists: false, entries: 0 });
    assert.equal(result.needsConfirm, true);
  });

  test("a bulk folder inside a synced store is refused", async () => {
    for (const bulk of [join(store("lantern"), "bulk"), join(store("ember"), "x")]) {
      const res = await post("lantern", { bulk, confirmEmpty: true });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /inside the synced store/);
    }
    const global = await post("lantern", { bulkRoot: join(store("ember"), "bulk"), confirmEmpty: true });
    assert.equal(global.status, 409);
  });

  test("a store inside another project's store is refused", async () => {
    const res = await post("lantern", { store: join(store("ember"), "nested"), confirmEmpty: true });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /inside the synced store of ember/);
  });

  test("a store inside another project's bulk folder is refused", async () => {
    const res = await post("lantern", { store: join(root, "ember-bulk", "lantern-store"), confirmEmpty: true });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /inside the bulk folder of ember/);
  });

  test("a roots change without the identity or the page's header is refused", async () => {
    const body = JSON.stringify({ bulk: join(root, "anywhere"), confirmEmpty: true });
    const noSecret = await fetch(`${base}/p/lantern/api/settings/roots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetsmith-fleet": "1" },
      body,
    });
    assert.equal(noSecret.status, 401);
    const noHeader = await fetch(`${base}/p/lantern/api/settings/roots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetsmith-secret": SECRET },
      body,
    });
    assert.equal(noHeader.status, 403);
    assert.equal(existsSync(join(root, "anywhere")), false);
  });

  test("a folder under a file is refused, not failed", async () => {
    writeFileSync(join(root, "notes.txt"), "");
    const res = await post("lantern", { bulk: join(root, "notes.txt", "lantern"), confirmEmpty: true });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /is not a folder/);
  });

  test("a folder that cannot be written is refused", { skip: process.getuid?.() === 0 }, async () => {
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      const res = await post("lantern", { bulk: join(locked, "lantern"), confirmEmpty: true });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /cannot be written/);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("a change while a run of the project holds its runner lock is refused", async () => {
    const lock = (await tryLock(runnerLockName(store("lantern")), "test")) as Lock;
    try {
      const res = await post("lantern", { bulk: join(root, "elsewhere"), confirmEmpty: true });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /in progress/);
    } finally {
      await lock.release();
    }
  });

  test("a store change while a run holds the current store's runner lock is refused", async () => {
    const lock = (await tryLock(runnerLockName(store("lantern")), "test")) as Lock;
    try {
      const res = await post("lantern", { store: join(root, "synced-3", "lantern-store"), confirmEmpty: true });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /in progress/);
    } finally {
      await lock.release();
    }
  });

  test("a bulk folder that holds a synced store is refused", async () => {
    const res = await post("lantern", { bulk: join(root, "synced"), confirmEmpty: true });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /holds the synced store/);
  });

  test("a change while a batch of the project is running is refused", async () => {
    const entry = addToQueue(store("ember"), {
      version: 2,
      name: "night",
      project: "Fixture",
      round: "r1",
      workers: {
        fake: {
          transport: { kind: "subprocess", argv: ["true"] },
          tool: { name: "fake", version: "1.0.0" },
          image: null,
          variants: { default: { min_vram_mib: 0 } },
        },
      },
      stages: [{ stage: "concept", worker: "fake", needs: [], params: {}, gate: "checks", placement: "local" }],
      assets: [{ id: "copper-bell", kind: "prop", params: {} }],
    });
    writeEntry(store("ember"), { ...entry, state: "running" });
    try {
      const res = await post("ember", { bulk: join(root, "elsewhere"), confirmEmpty: true });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /in progress/);
    } finally {
      rmSync(join(store("ember"), "_pipeline", "queue"), { recursive: true });
    }
  });

  test("an empty new folder while the old one holds files needs the person's confirmation", async () => {
    const res = await post("lantern", { bulk: join(root, "big-disk", "lantern") });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { needsConfirm: boolean }).needsConfirm, true);
    assert.equal(written().projects[0].bulk, undefined);
  });

  test("changing a bulk folder writes the config, keeps a backup away from it, and the runner resolves the new path; no file moves", async () => {
    const before = { store: listing(store("lantern")), bulk: listing(join(root, "bulk")) };
    const original = readFileSync(config, "utf8");
    const target = join(root, "big-disk", "lantern");

    const res = await post("lantern", { bulk: target, confirmEmpty: true });
    assert.equal(res.status, 200, await res.clone().text());

    assert.equal(written().projects[0].bulk, target);
    assert.equal(written().projects[1].bulk, join(root, "ember-bulk"));
    assert.equal(written().bulk_root, join(root, "bulk"));
    assert.equal(bulkRootInConfig(store("lantern"), config), target);
    assert.equal((await roots())[0]?.bulk, target);
    assert.equal(statSync(target).isDirectory(), true);
    assert.deepEqual(readdirSync(target), []);

    assert.deepEqual(readdirSync(dirname(config)), ["dashboard.json"]);
    const backups = join(state, "assetsmith", "config-backups");
    const [backup] = readdirSync(backups);
    assert.ok(backup);
    assert.equal(readFileSync(join(backups, backup), "utf8"), original);

    assert.deepEqual(listing(store("lantern")), before.store);
    assert.deepEqual(listing(join(root, "bulk")), before.bulk);
  });

  test("changing a synced store keeps the files in the old one and moves nothing", async () => {
    const before = listing(store("lantern"));
    const target = join(root, "synced-2", "lantern-store");
    const res = await post("lantern", { store: target, confirmEmpty: true });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(written().projects[0].store, target);
    assert.deepEqual(listing(store("lantern")), before);
    assert.deepEqual(readdirSync(target), []);
    assert.equal((await roots())[0]?.store, target);
  });

  test("a default bulk root change while a run of a project that inherits it is in progress is refused", async () => {
    const lock = (await tryLock(runnerLockName(store("fern")), "test")) as Lock;
    try {
      const res = await post("lantern", { bulkRoot: join(root, "bulk-2"), confirmEmpty: true });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /of fern is in progress/);
    } finally {
      await lock.release();
    }
  });

  test("a default bulk root that would put an inherited bulk folder inside a store is refused", async () => {
    const res = await post("lantern", { bulkRoot: join(store("ember"), "bulk"), confirmEmpty: true });
    assert.equal(res.status, 409);
    assert.match(
      ((await res.json()) as { error: string }).error,
      /bulk folder of fern, is inside the synced store of ember/,
    );
  });

  test("changing the default bulk root writes bulk_root and moves nothing", async () => {
    const before = listing(join(root, "bulk"));
    const res = await post("lantern", { bulkRoot: join(root, "bulk-2"), confirmEmpty: true });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(written().bulk_root, join(root, "bulk-2"));
    assert.deepEqual(listing(join(root, "bulk")), before);
    assert.equal(existsSync(join(root, "bulk-2")), true);
    assert.equal(bulkRootInConfig(store("fern"), config), join(root, "bulk-2", "fern"));
    assert.equal(bulkRootInConfig(store("ember"), config), join(root, "ember-bulk"));
  });
});

describe("the id hint and a single-store config", () => {
  let root: string;
  let servers: ChildProcess[] = [];

  before(() => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-roots-default-"));
    mkdirSync(join(root, "store"));
    mkdirSync(join(root, "other-store"));
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
  });

  after(() => {
    for (const server of servers) server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  const start = async (name: string, data: object, env: Record<string, string> = {}) => {
    const config = join(root, name, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
      ...data,
    });
    const started = await startDashboard(config, { XDG_STATE_HOME: join(root, "state"), ...env });
    servers = [...servers, started.server];
    return { ...started, config };
  };
  const rootsAt = async (base: string) =>
    ((await (await fetch(`${base}/p/default/api/settings`)).json()) as { roots: Root[] }).roots;

  test("a listed project with the id default carries a hint to set a real id", async () => {
    const { base } = await start("listed", {
      bulk_root: join(root, "bulk"),
      projects: [{ id: "default", name: "Demo", store: join(root, "store") }],
    });
    assert.match((await rootsAt(base))[0]?.idHint ?? "", /set a real project id/i);
  });

  test("a single-store config, whose bulk root is not split by id, carries no hint", async () => {
    const { base } = await start("single", { store: join(root, "store"), bulk_root: join(root, "bulk") });
    assert.equal((await rootsAt(base))[0]?.idHint, undefined);
  });

  test("a store named both in the config and in the environment cannot be changed", async () => {
    const { base, config } = await start(
      "same",
      { store: join(root, "store") },
      { ASSETSMITH_STORE: join(root, "store") },
    );
    const res = await fetch(`${base}/p/default/api/settings/roots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetsmith-fleet": "1", "x-assetsmith-secret": SECRET },
      body: JSON.stringify({ store: join(root, "store-2"), confirmEmpty: true }),
    });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /--store or ASSETSMITH_STORE/);
    assert.equal(JSON.parse(readFileSync(config, "utf8")).store, join(root, "store"));
  });

  test("a config file that is a symlink stays a symlink and its target gets the change", async () => {
    const target = join(root, "dotfiles", "dashboard.json");
    writeJson(target, {
      title: "Fixture",
      store: join(root, "store"),
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    const link = join(root, "linked", "dashboard.json");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link);
    const started = await startDashboard(link, { XDG_STATE_HOME: join(root, "state") });
    servers = [...servers, started.server];
    const res = await fetch(`${started.base}/p/default/api/settings/roots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetsmith-fleet": "1", "x-assetsmith-secret": SECRET },
      body: JSON.stringify({ bulk: join(root, "linked-bulk") }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(JSON.parse(readFileSync(target, "utf8")).bulk, join(root, "linked-bulk"));
  });

  test("a single-store config whose store comes from the environment refuses every root change", async () => {
    const { base, config } = await start(
      "env",
      { store: join(root, "store") },
      { ASSETSMITH_STORE: join(root, "other-store") },
    );
    const state = (await (await fetch(`${base}/p/default/api/settings`)).json()) as { canChangeRoots: boolean };
    assert.equal(state.canChangeRoots, false);
    const res = await fetch(`${base}/p/default/api/settings/roots`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-assetsmith-fleet": "1", "x-assetsmith-secret": SECRET },
      body: JSON.stringify({ bulk: join(root, "bulk-x"), confirmEmpty: true }),
    });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /--store or ASSETSMITH_STORE/);
    assert.equal(JSON.parse(readFileSync(config, "utf8")).bulk, undefined);
  });
});
