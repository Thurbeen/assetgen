import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { startDashboard } from "./dashboard-server.ts";

const TOKEN = "launch-token-for-the-test";

function stub(folder: string, name: string, script: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, name), 0o755);
}

async function startServer(
  home: string,
  path: string,
  extraEnv: Record<string, string> = {},
  extraArgs: string[] = [],
) {
  return startDashboard(extraArgs, {
    env: { HOME: home, PATH: path, THURCAST_APP_TOKEN: TOKEN, ...extraEnv },
    stdin: "pipe",
  });
}

const asApp = { "X-Thurcast-Fleet": "1", "X-Thurcast-Secret": TOKEN };

type Detection = {
  title: string;
  fleet: { found: boolean; path?: string; version?: string; doctor?: { ok: boolean }; install: { command: string } };
  harnesses: { id: string; name: string; found: boolean; signedIn?: boolean; login: string }[];
  project: { profiles: string[]; bulkRoot: string | null };
};

async function detect(base: string): Promise<Detection> {
  const answer = await fetch(`${base}/api/onboarding`, { headers: asApp });
  assert.equal(answer.status, 200);
  return (await answer.json()) as Detection;
}

const post = (base: string, path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...asApp, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

describe("onboarding on a machine with nothing set up", () => {
  let root: string;
  let home: string;
  let bin: string;
  let server: ChildProcess;
  let base: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-onboarding-"));
    home = join(root, "home");
    bin = join(root, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    ({ server, base } = await startServer(home, bin));
  });

  after(() => {
    server.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  test("with no config the dashboard starts and sends / to the wizard", async () => {
    const answer = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(answer.status, 302);
    assert.equal(answer.headers.get("location"), "/welcome");
    const page = await fetch(`${base}/welcome`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /welcome\.js/);
  });

  test("detection needs the app's launch token", async () => {
    assert.equal((await fetch(`${base}/api/onboarding`, { headers: { "X-Thurcast-Fleet": "1" } })).status, 401);
    assert.equal((await fetch(`${base}/api/onboarding`, { headers: { "X-Thurcast-Secret": TOKEN } })).status, 403);
  });

  test("Fleet and every harness report not found, with the instructions, then check again passes once they exist", async () => {
    const before = await detect(base);
    assert.equal(before.title, "Thurcast");
    assert.equal(before.fleet.found, false);
    assert.match(before.fleet.install.command, /curl -fsSL https:\/\/raw\.githubusercontent\.com\/Thurbeen\/thurbox\//);
    assert.deepEqual(
      before.harnesses.map((h) => [h.id, h.found]),
      [
        ["claude", false],
        ["codex", false],
      ],
    );
    assert.deepEqual(
      before.harnesses.map((h) => h.login),
      ["claude auth login", "codex login"],
    );

    stub(
      join(home, ".local", "bin"),
      "fleet",
      'case "$1" in --version) echo "fleet 9.9.9";; doctor) echo "ok    store";; esac',
    );
    stub(bin, "claude", 'case "$1" in --version) echo "1.0.0 (Claude Code)";; auth) exit 0;; esac');
    stub(bin, "codex", 'case "$1" in --version) echo "codex-cli 1.0.0";; login) echo "Not logged in"; exit 1;; esac');

    const again = await detect(base);
    assert.equal(again.fleet.found, true);
    assert.equal(again.fleet.path, join(home, ".local", "bin", "fleet"));
    assert.equal(again.fleet.version, "fleet 9.9.9");
    assert.equal(again.fleet.doctor?.ok, true);
    const [claude, codex] = again.harnesses;
    assert.deepEqual([claude?.found, claude?.signedIn], [true, true]);
    assert.deepEqual([codex?.found, codex?.signedIn], [true, false]);
  });
});

describe("creating the first project through the wizard", () => {
  let root: string;
  let home: string;
  let server: ChildProcess;
  let base: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-onboarding-project-"));
    home = join(root, "home");
    mkdirSync(join(home, ".config", "thurcast"), { recursive: true });
    ({ server, base } = await startServer(home, join(root, "bin")));
  });

  after(() => {
    server.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  test("lists the bundled profiles and has no bulk root to offer", async () => {
    const { project } = await detect(base);
    assert.ok(project.profiles.includes("generic"));
    assert.equal(project.bulkRoot, null);
  });

  test("progress is kept, so a skipped step can be resumed", async () => {
    const saved = await post(base, "/api/onboarding/progress", { step: "project", skipped: ["fleet"] });
    assert.equal(saved.status, 200);
    const { progress } = (await (await fetch(`${base}/api/onboarding`, { headers: asApp })).json()) as {
      progress: unknown;
    };
    assert.deepEqual(progress, { step: "project", skipped: ["fleet"] });
  });

  test("writes the store marker and the projects list, and the new project's Ideas page answers", async () => {
    const store = join(root, "synced", "meadow");
    const bulk = join(root, "bulk", "meadow");
    const created = await post(base, "/api/onboarding/project", {
      id: "meadow",
      name: "Meadow",
      profile: "generic",
      store,
      bulk,
    });
    assert.equal(created.status, 200);
    assert.deepEqual(await created.json(), { id: "meadow", home: "/p/meadow/ideas" });

    const config = JSON.parse(readFileSync(join(home, ".config", "thurcast", "dashboard.json"), "utf8"));
    assert.deepEqual(config, {
      projects: [{ id: "meadow", name: "Meadow", profile: "generic", store, bulk }],
    });
    const marker = JSON.parse(readFileSync(join(store, "_pipeline", "store.json"), "utf8"));
    assert.equal(marker.version, 2);
    assert.match(marker.id, /^[0-9a-f]{12}$/);
    assert.ok(existsSync(bulk));

    const homePage = await fetch(`${base}/p/meadow/api/home`);
    assert.equal(homePage.status, 200);
    const root_ = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(root_.headers.get("location"), "/p/meadow/pipeline");

    const idea = { title: "Lamp", note: "A lamp" };
    const send = (path: string, body: object, headers: Record<string, string>) =>
      fetch(`${base}/p/meadow${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base, "X-Thurcast-Fleet": "1", ...headers },
        body: JSON.stringify(body),
      });
    const add = (headers: Record<string, string>) => send("/api/references", idea, headers);
    assert.equal((await add({})).status, 401);
    assert.equal((await add({ "X-Thurcast-Secret": "another token" })).status, 401);
    assert.equal((await add({ "X-Thurcast-Secret": TOKEN })).status, 200);

    const app = { "X-Thurcast-Secret": TOKEN };
    assert.equal((await send("/api/runs/start", { dry_run: true }, {})).status, 401);
    assert.equal((await send("/api/runs/start", { dry_run: true }, app)).status, 200);
    const nothingQueued = await send("/api/runs/start", {}, app);
    assert.equal(nothingQueued.status, 409, "refused for the empty queue, not for the caller or the rate");
    const rentals = await send("/api/settings/rentals", { enabled: true }, app);
    assert.equal(rentals.status, 403, "a 401 would make the page drop a good token");
    assert.match(((await rentals.json()) as { error: string }).error, /fleet\.access/);
  });

  test("refuses a store inside an existing store, an id already listed, and a folder that is not empty", async () => {
    const inside = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "synced", "meadow", "harbor"),
      bulk: "",
    });
    assert.equal(inside.status, 409);
    assert.match(((await inside.json()) as { error: string }).error, /inside a folder of the project meadow/);

    const twice = await post(base, "/api/onboarding/project", {
      id: "meadow",
      name: "Meadow again",
      profile: "generic",
      store: join(root, "synced", "other"),
      bulk: "",
    });
    assert.equal(twice.status, 409);

    const full = join(root, "full");
    mkdirSync(full);
    writeFileSync(join(full, "notes.txt"), "someone's files");
    const notEmpty = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: full,
      bulk: "",
    });
    assert.equal(notEmpty.status, 409);

    const inStore = join(root, "synced", "meadow", "exports");
    mkdirSync(inStore);
    symlinkSync(inStore, join(root, "linked"));
    const throughLink = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "linked"),
      bulk: "",
    });
    assert.equal(throughLink.status, 409);
    assert.match(((await throughLink.json()) as { error: string }).error, /inside a folder of the project meadow/);
    assert.equal(existsSync(join(inStore, "_pipeline")), false);

    for (const bulk of [join(root, "synced", "meadow", "bulk"), join(root, "bulk", "meadow")]) {
      const sharedBulk = await post(base, "/api/onboarding/project", {
        id: "harbor",
        name: "Harbor",
        profile: "generic",
        store: join(root, "synced", "harbor"),
        bulk,
      });
      assert.equal(sharedBulk.status, 409, bulk);
    }
    assert.equal(existsSync(join(root, "synced", "meadow", "bulk")), false);

    const config = JSON.parse(readFileSync(join(home, ".config", "thurcast", "dashboard.json"), "utf8"));
    assert.equal(config.projects.length, 1);
  });

  test("a second project defaults its bulk folder to the configured bulk root plus its id", async () => {
    const file = join(home, ".config", "thurcast", "dashboard.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...config, bulk_root: join(root, "bulk") }));
    const { project } = await detect(base);
    assert.equal(project.bulkRoot, join(root, "bulk"));
    const sameFolder = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "bulk", "harbor"),
      bulk: "",
    });
    assert.equal(sameFolder.status, 409);
    writeFileSync(join(root, "a-file"), "");
    const aFile = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "a-file"),
      bulk: "",
    });
    assert.equal(aFile.status, 409);
    const bulkFile = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "synced", "harbor"),
      bulk: join(root, "a-file"),
    });
    assert.equal(bulkFile.status, 409);
    assert.equal(existsSync(join(root, "synced", "harbor")), false);
    const created = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "synced", "harbor"),
      bulk: "",
    });
    assert.equal(created.status, 200);
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(written.projects[1].bulk, join(root, "bulk", "harbor"));
  });
});

describe("a dashboard that runs one store from --store", () => {
  let root: string;
  let home: string;
  let server: ChildProcess;
  let base: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-onboarding-single-"));
    home = join(root, "home");
    mkdirSync(home);
    mkdirSync(join(root, "store"));
    ({ server, base } = await startServer(home, join(root, "bin"), {}, ["--store", join(root, "store")]));
  });

  after(() => {
    server.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });

  test("refuses to create a project and writes no config, so the server still starts next time", async () => {
    const refused = await post(base, "/api/onboarding/project", {
      id: "harbor",
      name: "Harbor",
      profile: "generic",
      store: join(root, "harbor"),
      bulk: "",
    });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /one store/);
    assert.equal(existsSync(join(home, ".config", "thurcast", "dashboard.json")), false);
    assert.equal(existsSync(join(root, "harbor")), false);
    assert.equal((await fetch(`${base}/api/summary`)).status, 200);
  });
});
