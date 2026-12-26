import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { useBulkRoot } from "../../core/src/bulk.ts";
import { sha256Of } from "../../core/src/references/library.ts";
import type { Manifest } from "../../core/src/documents.ts";
import { encodeRgb, filled } from "../../core/src/image/pixels.ts";
import { batch, readManifestJson, stage, tempDir } from "../../core/test/runner/support.ts";
import type { Scope } from "../src/api.ts";
import { type AssetLine, assetLine, type PlacedEntry, type PlacedTry } from "../src/asset-line.ts";
import {
  answer,
  emptyProject,
  fileOf,
  lines,
  refusal,
  type Side,
  snapshot,
  thurcast,
  shownNow,
} from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

type LocatedTry = PlacedTry & { file?: string; preview_file?: string };
type Located = Omit<AssetLine, "versions"> & {
  versions: (Omit<PlacedEntry, "results"> & { results: { tries: LocatedTry[] }[] })[];
};
type Sheet = { sheet: string; width: number; cells: { version: number; state: string; file?: string }[] };
type Compared = { a: { preview: string }; b: { preview: string; preview_file: string }; sheet: Sheet };

const LAUNCHER = join(import.meta.dirname, "..", "src", "launch.mjs");
const folder = tempDir("line");
const drawing = (name: string, level: number) => {
  const file = join(folder, `${name}.png`);
  writeFileSync(file, encodeRgb(filled(400, 400, [level, 100, 50])));
  return file;
};
const picture = (seed: number) => ({ seed, copies: { "front.png": drawing(`seed-${seed}`, seed * 20) } });
const manifestPath = ({ world }: Side, asset: string) => join(world.store, asset, "manifest.json");

function rerun(at: Side, settings: Record<string, unknown>) {
  const set = Object.entries(settings).flatMap(([key, value]) => ["--set", `${key}=${JSON.stringify(value)}`]);
  return answer<{ batch: string }>(at, "batch", "rerun", "lantern", "picture", ...set).batch;
}

function drawnTwiceThenQueued(): Side {
  const at = emptyProject();
  const first = batch(at.world, "props-1", ["lantern"], [stage("picture", { params: picture(1) })]);
  answer(at, "batch", "add", fileOf("one.json", first));
  answer(at, "batch", "run");
  answer(
    at,
    "review",
    "redo",
    "lantern",
    "r1",
    "picture",
    ...shownNow(at, "lantern", "picture"),
    "--comment",
    "the handle is too thick",
  );
  answer(at, "batch", "run", rerun(at, picture(2)));
  rerun(at, picture(3));
  return at;
}

function withoutRunBlocks(at: Side, asset: string) {
  const manifest = readManifestJson(at.world, "lantern") as unknown as {
    id: string;
    rounds: Record<
      string,
      { version?: number; comment?: string; redo_of?: string; stages: Record<string, { run?: object }> }
    >;
  };
  manifest.id = asset;
  for (const round of Object.values(manifest.rounds)) {
    delete round.version;
    delete round.comment;
    delete round.redo_of;
    for (const record of Object.values(round.stages)) delete record.run;
  }
  cpSync(join(at.world.store, "lantern"), join(at.world.store, asset), { recursive: true });
  writeFileSync(manifestPath(at, asset), JSON.stringify(manifest));
}

const get = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { headers: { Connection: "close", ...headers } });

describe("the versions of an asset on one line, in the command and the route", () => {
  let at: Side;
  let server: Awaited<ReturnType<typeof startDashboard>>;
  before(async () => {
    at = drawnTwiceThenQueued();
    withoutRunBlocks(at, "anvil");
    server = await startDashboard(["--config", at.config], { env: at.world.env });
  });
  after(() => server.server.kill());

  test("each version has its number, state, why, change and files, and queued work is the last one", () => {
    const { versions, current } = answer<Located>(at, "asset", "versions", "lantern");
    assert.deepEqual(
      versions.map(({ version, state, current: isCurrent }) => [version, state, isCurrent]),
      [
        [1, "redo asked", false],
        [2, "checked", true],
        [3, "queued", false],
      ],
    );
    assert.equal(current, 2);
    assert.deepEqual(versions[1]?.why, { said: "the handle is too thick", in: "redo", on_version: 1 });
    assert.deepEqual(versions[2]?.results, []);
    const [made] = versions[1]?.results[0]?.tries ?? [];
    assert.ok(existsSync(made?.file ?? "") && existsSync(made?.preview_file ?? ""));
  });

  test("--text says what section 7 of the design says, with no stored round or batch name", () => {
    const said = lines(at, "asset", "versions", "lantern");
    assert.match(said, /^lantern · 3 versions · current: Version 2 \(the newest whose steps ended well\)$/m);
    assert.match(said, /^ {2}1 {2}\d{1,2} [A-Z][a-z]{2} +redo asked {2}first version$/m);
    assert.match(said, /^ {2}2 .* checked {2}why: "the handle is too thick" \(redo comment on Version 1\)$/m);
    assert.match(said, /changed: .*seed 1 → 2/);
    assert.match(said, /^ {5}picture {2}lantern\/.*front\.png$/m);
    assert.match(said, /^Sheet of every version: thurcast sheet versions lantern$/m);
    assert.doesNotMatch(said, /props-1/);
  });

  test("a record with no run block reads not recorded for why, place and cost", () => {
    const said = lines(at, "asset", "versions", "anvil");
    assert.match(said, /^ {2}2 .*why: not recorded$/m);
    assert.match(said, /made with: .*place not recorded.*cost not recorded$/m);
  });

  test("reading the line, its text and its route changes no file of the store", async () => {
    const before = snapshot(at.world.store);
    for (const asset of ["lantern", "anvil"]) lines(at, "asset", "versions", asset);
    await get(`${server.base}/p/demo/api/asset-versions?asset=lantern`);
    lines(at, "sheet", "versions", "lantern");
    assert.deepEqual(snapshot(at.world.store), before);
  });

  test("the route gives the same data, and the tag of a preview saves sending it again", async () => {
    const served = (await (await get(`${server.base}/p/demo/api/asset-versions?asset=lantern`)).json()) as AssetLine;
    const said = answer<Located & { sheet?: string }>(at, "asset", "versions", "lantern");
    delete said.sheet;
    for (const { tries } of said.versions.flatMap(({ results }) => results))
      for (const each of tries) {
        delete each.file;
        delete each.preview_file;
      }
    assert.deepEqual(served, said);
    const small = served.versions[1]?.results[0]?.tries[0]?.small;
    assert.ok(small?.tag);
    const first = await get(`${server.base}${small.address}`);
    assert.deepEqual([first.status, first.headers.get("etag")], [200, small.tag]);
    const again = await get(`${server.base}${small.address}`, { "If-None-Match": small.tag });
    assert.equal(again.status, 304);
  });

  test("an asset the project does not hold is refused, also through a path", async () => {
    assert.match(refusal(at, "asset", "versions", "teapot").error, /no asset teapot.*run list/);
    for (const asset of ["teapot", "..%2Flantern", ""])
      assert.equal((await get(`${server.base}/p/demo/api/asset-versions?asset=${asset}`)).status, 404, asset);
  });

  test("one sheet shows every version with its number, and compare --sheet shows two", () => {
    const sheet = answer<Sheet>(at, "sheet", "versions", "lantern");
    assert.deepEqual(
      sheet.cells.map(({ version, state, file }) => [version, state, file !== undefined]),
      [
        [1, "redo asked", true],
        [2, "checked", true],
        [3, "queued", false],
      ],
    );
    assert.ok(existsSync(sheet.sheet));
    const compared = answer<Compared>(at, "asset", "compare", "lantern", "1", "2", "--sheet");
    assert.deepEqual(
      compared.sheet.cells.map(({ version }) => version),
      [1, 2],
    );
    assert.match(compared.a.preview, /^lantern\/.*front\.png$/);
    assert.ok(existsSync(compared.b.preview_file));
  });

  test("an asset that is only queued is one queued version", () => {
    const waiting = batch(at.world, "props-9", ["oil-lamp"], [stage("picture", { params: picture(5) })]);
    answer(at, "batch", "add", fileOf("nine.json", waiting));
    const { versions, current } = answer<Located>(at, "asset", "versions", "oil-lamp");
    assert.deepEqual(
      versions.map(({ version, state, made_with }) => [version, state, made_with]),
      [[1, "queued", null]],
    );
    assert.equal(current, null);
  });
});

test("the comment of a regenerate is the why of the version it makes", () => {
  const at = emptyProject();
  const first = batch(
    at.world,
    "props-1",
    ["lantern"],
    [stage("picture", { params: { files: ["front.png"], seed: 1 } })],
  );
  answer(at, "batch", "add", fileOf("one.json", first));
  answer(at, "batch", "run");
  answer(at, "asset", "regenerate", "lantern", "--comment", "more detail on the glass", "--set", "picture.seed=2");
  const { versions } = answer<Located>(at, "asset", "versions", "lantern");
  assert.deepEqual(
    versions.map(({ why, state }) => [why, state]),
    [
      [null, "checked"],
      [{ said: "more detail on the glass", in: "regenerate" }, "checked"],
    ],
  );
});

const readManifest = (store: string, asset: string) =>
  JSON.parse(readFileSync(join(store, asset, "manifest.json"), "utf8")) as Manifest;

test("a batch resumed on the queue and a failed step tried again are queued versions", () => {
  const at = emptyProject();
  const world = at.world;
  const add = (name: string, asset: string, params: object) =>
    answer(
      at,
      "batch",
      "add",
      fileOf("b.json", batch(world, name, [asset], [stage("picture", { params: { ...params } })])),
    );
  const states = (asset: string) =>
    answer<Located>(at, "asset", "versions", asset).versions.map(({ state, fault }) => [state, fault]);
  add("held-1", "teapot", { files: ["front.png"] });
  answer(at, "batch", "stop", "held-1", "--reason", "wait");
  assert.deepEqual(states("teapot"), []);
  answer(at, "batch", "resume", "held-1");
  assert.deepEqual(states("teapot"), [["queued", null]]);
  add("fails-1", "anvil", { fail: "out of GPU memory" });
  thurcast(at, "batch", "run", "fails-1");
  assert.equal(states("anvil")[0]?.[0], "failed");
  add("fails-2", "anvil", { fail: "out of GPU memory" });
  assert.deepEqual(states("anvil"), [["queued", null]]);
});

test("a queued version of two steps does not say that the second one is missing", () => {
  const at = emptyProject();
  const both = (name: string, seed: number, round: string) => {
    const stages = [
      stage("picture", { params: { files: ["front.png"], seed } }),
      stage("shape", { needs: ["picture"], params: { files: ["model.glb"] } }),
    ];
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, name, ["lantern"], stages, { round })));
  };
  both("props-1", 1, "r1");
  answer(at, "batch", "run");
  both("props-2", 2, "r2");
  const second = answer<Located>(at, "asset", "versions", "lantern").versions[1];
  assert.equal(second?.state, "queued");
  assert.deepEqual(
    second?.changed?.list.map(({ what }) => what),
    ["value"],
  );
});

test("a queued redo comes after the version it answers, with or without written versions", () => {
  const at = emptyProject();
  const gated = [
    stage("picture", { gate: "owner", params: { files: ["front.png"] } }),
    stage("shape", { needs: ["picture"] }),
  ];
  answer(at, "batch", "add", fileOf("b.json", batch(at.world, "props-1", ["lantern"], gated)));
  answer(at, "batch", "run");
  answer(
    at,
    "review",
    "redo",
    "lantern",
    "r1",
    "picture",
    ...shownNow(at, "lantern", "picture"),
    "--comment",
    "too thick",
  );
  const isInOrder = () => {
    const { versions } = answer<Located>(at, "asset", "versions", "lantern");
    assert.deepEqual(
      versions.map(({ version, state }) => [version, state]),
      [
        [1, "redo asked"],
        [2, "queued"],
      ],
    );
    assert.deepEqual(versions[1]?.why, { said: "too thick", in: "redo", on_version: 1 });
    const [first, second] = versions.map((entry) => Date.parse(entry.at));
    assert.ok(first !== undefined && second !== undefined && first <= second, "the dates follow the versions");
  };
  isInOrder();
  const manifest = JSON.parse(readFileSync(manifestPath(at, "lantern"), "utf8"));
  delete manifest.rounds.r1.version;
  writeFileSync(manifestPath(at, "lantern"), JSON.stringify(manifest));
  isInOrder();
});

test("each queued rerun is a version of its own, with the same changes as after it ran", () => {
  const at = emptyProject();
  const first = batch(
    at.world,
    "props-1",
    ["lantern"],
    [stage("picture", { params: { files: ["front.png"], seed: 1 } })],
  );
  answer(at, "batch", "add", fileOf("b.json", first));
  answer(at, "batch", "run");
  rerun(at, { seed: 2 });
  rerun(at, { seed: 3 });
  const seeds = () =>
    answer<Located>(at, "asset", "versions", "lantern").versions.map(({ version, state, changed }) => [
      version,
      state,
      ...(changed?.list ?? []).map((change) => (change.what === "value" ? [change.old, change.new] : change.what)),
    ]);
  assert.deepEqual(seeds(), [
    [1, "checked"],
    [2, "queued", [1, 2]],
    [3, "queued", [2, 3]],
  ]);
  answer(at, "batch", "run");
  assert.deepEqual(seeds(), [
    [1, "checked"],
    [2, "checked", [1, 2]],
    [3, "checked", [2, 3]],
  ]);
});

test("a running version keeps its place while other reruns wait behind it", async () => {
  const at = emptyProject();
  const go = join(tempDir("line-go"), "go");
  const first = batch(
    at.world,
    "props-1",
    ["lantern"],
    [stage("picture", { params: { files: ["front.png"], seed: 1 } })],
  );
  answer(at, "batch", "add", fileOf("b.json", first));
  answer(at, "batch", "run");
  rerun(at, { seed: 2, hold_until_file: go });
  rerun(at, { seed: 3 });
  rerun(at, { seed: 4 });
  const running = spawn(process.execPath, [LAUNCHER, "--config", at.config, "batch", "run", "--all"], {
    env: at.world.env,
    stdio: "ignore",
  });
  const ended = once(running, "exit");
  try {
    const deadline = Date.now() + 60_000;
    while (!readFileSync(manifestPath(at, "lantern"), "utf8").includes('"running"')) {
      assert.ok(Date.now() < deadline, "the rerun did not start");
      await sleep(100);
    }
    const { versions } = answer<Located>(at, "asset", "versions", "lantern");
    const seeds = versions.map(({ changed }) =>
      changed?.list.flatMap((change) =>
        change.what === "value" && change.field === "seed" ? [change.old, change.new] : [],
      ),
    );
    assert.deepEqual(
      versions.map(({ version, state }) => [version, state]),
      [
        [1, "checked"],
        [2, "running"],
        [3, "queued"],
        [4, "queued"],
      ],
    );
    assert.deepEqual(seeds.slice(1), [
      [1, 2],
      [2, 3],
      [3, 4],
    ]);
  } finally {
    writeFileSync(go, "");
    await ended;
  }
});

test("a sheet of two versions without a preview says so of those two", () => {
  const at = emptyProject();
  const made = batch(
    at.world,
    "props-1",
    ["lantern"],
    [
      stage("picture", { params: { copies: { "front.png": drawing("two", 40) } } }),
      stage("shape", { params: { files: ["model.glb"] } }),
    ],
  );
  answer(at, "batch", "add", fileOf("b.json", made));
  answer(at, "batch", "run");
  answer(at, "batch", "rerun", "lantern", "shape", "--set", "seed=2");
  answer(at, "batch", "rerun", "lantern", "shape", "--set", "seed=3");
  answer(at, "batch", "run");
  const { no_sheet } = answer<{ no_sheet: string }>(at, "asset", "compare", "lantern", "2", "3", "--sheet");
  assert.equal(no_sheet, "neither Version 2 nor Version 3 of lantern has a preview");
});

test("a failed step stays queued while the batch that tries it again runs another asset", () => {
  const at = emptyProject();
  const params = { fail: "no memory" };
  const add = (name: string, assets: string[]) =>
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, name, assets, [stage("picture", { params })])));
  const stateOf = () => answer<Located>(at, "asset", "versions", "oil-lamp").versions[0]?.state;
  const nowRunning = (name: string) => {
    const path = join(at.world.store, "_pipeline", "queue", `${name}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), state: "running" }));
  };
  add("props-1", ["oil-lamp"]);
  thurcast(at, "batch", "run", "props-1");
  nowRunning("props-1");
  assert.equal(stateOf(), "failed", "its own batch already tried it");
  add("props-2", ["teapot", "oil-lamp"]);
  nowRunning("props-2");
  assert.equal(stateOf(), "queued");
});

test("a version with a model and no render keeps its place on the sheet as having no preview", () => {
  const at = emptyProject();
  const made = batch(
    at.world,
    "props-1",
    ["lantern"],
    [
      stage("picture", { params: { copies: { "front.png": drawing("only", 40) } } }),
      stage("shape", { params: { files: ["model.glb"] } }),
    ],
  );
  answer(at, "batch", "add", fileOf("one.json", made));
  answer(at, "batch", "run");
  answer(at, "batch", "rerun", "lantern", "shape", "--set", "seed=2");
  answer(at, "batch", "run");
  assert.match(lines(at, "sheet", "versions", "lantern"), /Version 2 {2}checked {2}no preview$/m);
});

function scopeOver(store: string): Scope {
  const config = { id: "demo", name: "Demo", store };
  return { dashboard: { projects: [config] }, config, env: {} } as unknown as Scope;
}

function storeOfMany(assets: number, versions: number): string {
  const store = tempDir("many");
  useBulkRoot(store, undefined);
  mkdirSync(join(store, "_pipeline"));
  writeFileSync(join(store, "_pipeline", "store.json"), JSON.stringify({ version: 2 }));
  const hash = (n: number) => n.toString(16).padStart(64, "0");
  const prompt = "a brass oil lamp with a tall glass chimney, on a plain light grey background, ".repeat(4);
  const roundOf = (n: number) => ({
    created_at: new Date(Date.UTC(2026, 10, 1, n)).toISOString(),
    version: n,
    ...(n > 1 ? { redo_of: `r${n - 1}`, comment: `the handle of number ${n} is still too thick, make it thin` } : {}),
    stages: {
      picture: {
        state: "checked",
        job_key: hash(n),
        inputs: {},
        params: { seed: n, steps: n, prompt: `${prompt}${n} words`, negative: `${prompt}not ${n}` },
        tool: { name: "fake", version: "1.0.0" },
        image: null,
        outputs: { [`picture/r${n}/front.png`]: hash(1000 + n) },
        metrics: {},
        provenance: { model_revision: null, tool_versions: {}, seed: n, assetgen_commit: "unknown" },
        run: {
          seconds: 38,
          cost: { usd: 0.01 },
          where: { place: "rented", gpu: { name: "NVIDIA GeForce RTX 4090", memory_mib: 24576 } },
          model: { name: "picture model", repository: "example/picture-model", revision: hash(n).slice(24) },
        },
      },
    },
  });
  for (let index = 0; index < assets; index += 1) {
    const id = index === 0 ? "lantern" : `anvil-${index}`;
    const rounds = Array.from({ length: index === 0 ? versions : 1 }, (_, n) => [`r${n + 1}`, roundOf(n + 1)] as const);
    mkdirSync(join(store, id));
    const manifest = { version: 2, project: "Demo", id, kind: "prop", rounds: Object.fromEntries(rounds) };
    writeFileSync(join(store, id, "manifest.json"), JSON.stringify(manifest));
    for (const [round] of index === 0 ? rounds : []) {
      mkdirSync(join(store, id, "picture", round), { recursive: true });
      cpSync(drawing("small", 90), join(store, id, "picture", round, "front.png"));
    }
  }
  return store;
}

describe("what reading one line costs", () => {
  const store = storeOfMany(500, 40);
  const reviews = join(store, "_pipeline", "reviews.json");
  const approved = {
    asset: "lantern",
    round: "r40",
    stage: "picture",
    decision: "approved",
    comment: "",
    outputs: readManifest(store, "lantern").rounds.r40?.stages.picture?.outputs,
    by: "owner",
    at: "2026-11-20T10:00:00.000Z",
  };
  writeFileSync(reviews, JSON.stringify({ version: 2, entries: [approved] }));

  test("in a store of 500 assets it reads one manifest, once, and hashes no reviewed picture", () => {
    const readFile = fs.readFileSync;
    const read: string[] = [];
    mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
      read.push(String(args[0]));
      return readFile(...args);
    });
    syncBuiltinESMExports();
    try {
      const { versions } = assetLine(scopeOver(store), "lantern");
      assert.deepEqual([versions.length, versions.at(-1)?.state], [40, "approved"]);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(read.sort(), [reviews, join(store, "lantern", "manifest.json")].sort());
  });

  test("40 versions with a comment, a preview and a changed prompt each are at most 64 KB", () => {
    const line = assetLine(scopeOver(store), "lantern");
    assert.ok(line.versions.every(({ results }) => results[0]?.tries[0]?.small));
    const size = Buffer.byteLength(JSON.stringify(line));
    assert.ok(size <= 64 * 1024, `the line is ${size} bytes`);
  });

  test("40 versions with a picture and a model each are sent in at most 64 KB", async () => {
    const both = storeOfMany(1, 40);
    const manifest = readManifest(both, "lantern");
    for (const [round, { stages }] of Object.entries(manifest.rounds)) {
      const { picture: drawn } = stages;
      assert.ok(drawn);
      const outputs = Object.fromEntries(
        ["model.glb", "still.png"].map((file) => [`shape/${round}/${file}`, sha256Of(Buffer.from(`${round}/${file}`))]),
      );
      stages.shape = { ...drawn, job_key: sha256Of(Buffer.from(round)), inputs: { ...drawn.outputs }, outputs };
      mkdirSync(join(both, "lantern", "shape", round), { recursive: true });
      cpSync(drawing("small", 90), join(both, "lantern", "shape", round, "still.png"));
    }
    writeFileSync(join(both, "lantern", "manifest.json"), JSON.stringify(manifest));
    const at = join(tempDir("both-config"), "dashboard.json");
    writeFileSync(at, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: both }] }));
    const { server, base } = await startDashboard(["--config", at]);
    try {
      const sent = await get(`${base}/p/demo/api/asset-versions?asset=lantern`);
      const size = Number(sent.headers.get("content-length"));
      const line = (await sent.json()) as AssetLine;
      assert.deepEqual([line.versions.length, line.versions[39]?.results.length], [40, 2]);
      assert.equal(sent.headers.get("content-encoding"), "gzip");
      assert.ok(size > 0 && size <= 64 * 1024, `the answer is ${size} bytes`);
    } finally {
      server.kill();
    }
  });

  test("a preview whose file is not on this computer keeps its entry and says so", () => {
    const manifest = readFileSync(join(store, "anvil-1", "manifest.json"), "utf8");
    assert.match(manifest, /front\.png/);
    const [entry] = assetLine(scopeOver(store), "anvil-1").versions;
    const [made] = entry?.results[0]?.tries ?? [];
    assert.deepEqual([made?.place, made?.small], ["missing", null]);
  });
});
