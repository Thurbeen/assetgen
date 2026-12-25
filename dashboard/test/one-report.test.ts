import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { addBatch, batch, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { start } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import { LARGE, largeStore } from "./large-store.ts";

const REPORTS = ["summary", "start", "steps", "workflow/graph", "paths", "board", "inbox", "status"];
const COUNTER = pathToFileURL(join(import.meta.dirname, "store-reads-log.ts")).href;
const GIVE_UP_MS = 15_000;
const POLL_MS = 10;

type Read = { path: string; bytes: number };
type Inbox = { total: number; groups: { items: { asset: string; round: string; stage: string }[] }[] };

let world: World;
let folder: string;
let configFile: string;
let dashboard: RunningDashboard;

const ask = (path: string, project = "large") => fetch(`${dashboard.base}/p/${project}/${path}`);
async function answered(path: string, project?: string): Promise<string> {
  const response = await ask(path, project);
  const text = await response.text();
  assert.equal(response.status, 200, `${path}: ${text.slice(0, 300)}`);
  return text;
}
const inbox = async () => JSON.parse(await answered("api/inbox")) as Inbox;

function readsSoFar(): Read[] {
  const log = join(folder, "reads.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Read);
}
const manifestsIn = (reads: Read[]) => reads.filter(({ path }) => path.endsWith("/manifest.json"));
const counted = (reads: Read[]) => ({
  manifests: manifestsIn(reads).length,
  files: reads.length,
  bytes: reads.reduce((sum, { bytes }) => sum + bytes, 0),
});

async function until(isTrue: () => boolean, what: string) {
  for (const end = Date.now() + GIVE_UP_MS; !isTrue(); await sleep(POLL_MS))
    assert.ok(Date.now() < end, `gave up waiting: ${what}`);
}

before(async () => {
  ({ world } = await largeStore());
  const small = makeWorld();
  addBatch(small, batch(small, "mugs-1", ["mug"], [stage("concept")]));
  configFile = join(tempDir("one-report"), "dashboard.json");
  const projects = [
    { id: "large", name: "Large", store: world.store },
    { id: "small", name: "Small", store: small.store },
  ];
  writeFileSync(configFile, JSON.stringify({ projects }));
  folder = tempDir("store-reads");
});

beforeEach(async () => {
  dashboard?.server.kill();
  rmSync(join(folder, "reads.jsonl"), { force: true });
  dashboard = await startDashboard(["--config", configFile], {
    env: {
      ...process.env,
      NODE_OPTIONS: `--import=${COUNTER}`,
      STORE_READS_LOG: folder,
      STORE_READS_OF: world.store,
    },
  });
});

after(() => dashboard?.server.kill());

test("eight report requests in a row, with no change between them, read the store once", async (t) => {
  for (const report of REPORTS) {
    const already = readsSoFar().length;
    await answered(`api/${report}`);
    t.diagnostic(`${report}: ${JSON.stringify(counted(readsSoFar().slice(already)))}`);
  }
  t.diagnostic(`all eight: ${JSON.stringify(counted(readsSoFar()))}`);
  assert.equal(manifestsIn(readsSoFar()).length, LARGE.assets);
});

test("eight report requests at once share one reading of the store", async (t) => {
  await Promise.all(REPORTS.map((report) => answered(`api/${report}`)));
  t.diagnostic(JSON.stringify(counted(readsSoFar())));
  assert.equal(manifestsIn(readsSoFar()).length, LARGE.assets);
});

test("a report the browser already has is answered as not changed, without reading the store", async () => {
  const headers = { "accept-encoding": "identity" };
  const seen: { report: string; tag: string }[] = [];
  for (const report of REPORTS) {
    const response = await fetch(`${dashboard.base}/p/large/api/${report}`, { headers });
    await response.arrayBuffer();
    seen.push({ report, tag: response.headers.get("etag") ?? assert.fail(`${report} has no ETag`) });
  }
  const askAgain = async ({ report, tag }: (typeof seen)[number]) => {
    const known = { ...headers, "if-none-match": tag };
    const response = await fetch(`${dashboard.base}/p/large/api/${report}`, { headers: known });
    return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
  };
  const already = manifestsIn(readsSoFar()).length;
  for (const each of seen) assert.deepEqual(await askAgain(each), { status: 304, bytes: 0 }, each.report);
  assert.equal(manifestsIn(readsSoFar()).length, already);

  const manifest = join(world.store, "amber-bench-000", "manifest.json");
  const before = readFileSync(manifest, "utf8");
  writeFileSync(manifest, before.replaceAll('"checked"', '"running"'));
  try {
    const steps = seen.find(({ report }) => report === "steps") ?? assert.fail("no steps");
    assert.equal((await askAgain(steps)).status, 200);
  } finally {
    writeFileSync(manifest, before);
  }
});

test("open pages of a store that does not change read it once", async (t) => {
  const ticksOf = async () => {
    const stream = await ask("events");
    let text = "";
    for await (const chunk of stream.body ?? []) {
      text += Buffer.from(chunk).toString("utf8");
      if (text.split("\n\n").length > 3) break;
    }
  };
  await Promise.all([ticksOf(), ticksOf()]);
  t.diagnostic(JSON.stringify(counted(readsSoFar())));
  assert.equal(manifestsIn(readsSoFar()).length, LARGE.assets);
});

test("small answers and another project's report arrive before a report in flight", async () => {
  const order: string[] = [];
  const noted = async (name: string, path: string, project?: string) => {
    await answered(path, project);
    order.push(name);
  };
  const hold = join(folder, "hold");
  writeFileSync(hold, "");
  try {
    const report = noted("report", "api/summary");
    await until(() => readsSoFar().length > 0, "the report reads the store");
    const small = Promise.all([
      noted("capabilities", "api/capabilities"),
      noted("static file", "app.css"),
      noted("other project", "api/summary", "small"),
    ]);
    await Promise.race([small, sleep(GIVE_UP_MS)]);
    rmSync(hold, { force: true });
    await Promise.all([report, small]);
  } finally {
    rmSync(hold, { force: true });
  }
  assert.equal(order.at(-1), "report", order.join(", "));
});

test("the server's start answer is the one the command line gives", async () => {
  const dashboardHere = loadDashboard(configFile, undefined);
  assert.deepEqual(JSON.parse(await answered("api/start")), JSON.parse(JSON.stringify(start(dashboardHere))));
});

test("the next answer has a decision made through the server", async () => {
  const { total, groups } = await inbox();
  const { asset, round, stage: step } = groups.flatMap(({ items }) => items)[0] ?? assert.fail("nothing to review");
  const sent = await fetch(`${dashboard.base}/p/large/api/stage-reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: dashboard.base },
    body: JSON.stringify({ asset, round, stage: step, decision: "approved", comment: "" }),
  });
  assert.equal(sent.status, 200, await sent.text());
  assert.equal((await inbox()).total, total - 1);
});

test("the next answer has a change to a manifest on disk that keeps its size and time", async () => {
  const { total, groups } = await inbox();
  const { asset } = groups.flatMap(({ items }) => items)[0] ?? assert.fail("nothing to review");
  const path = join(world.store, asset, "manifest.json");
  const { size, atime, mtime } = statSync(path);
  writeFileSync(path, readFileSync(path, "utf8").replaceAll('"checked"', '"running"'));
  utimesSync(path, atime, mtime);
  assert.equal(statSync(path).size, size);
  assert.equal((await inbox()).total, total - 1);
});
