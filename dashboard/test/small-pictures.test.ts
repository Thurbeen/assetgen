import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { writePng } from "../../core/test/mesh/shapes.ts";
import { tempDir } from "../../core/test/runner/support.ts";
import { keepWithin } from "../src/keep-within.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";

const PICTURES = Array.from({ length: 12 }, (_, n) => `crate-${n}`);
const bytesOf = async (answer: Response) => Buffer.from(await answer.arrayBuffer());

describe("small pictures are made beside the thread that answers, and kept over a restart", () => {
  const root = tempDir("small-pictures");
  const store = join(root, "store");
  const cache = join(root, "cache");
  const kept = join(cache, "thurcast", "thumbnails");
  const config = join(root, "dashboard.json");
  let dashboard: RunningDashboard;

  const start = () => startDashboard(["--config", config], { env: { ...process.env, XDG_CACHE_HOME: cache } });
  const small = (asset: string, headers = {}) =>
    fetch(`${dashboard.base}/p/demo/thumb/${asset}/concept.png?w=160`, { headers });

  before(async () => {
    const original = writePng(root, "original", 1024, 1024, (x, y) => [x & 255, y & 255, (x * y) & 255, 255]);
    for (const asset of PICTURES) {
      mkdirSync(join(store, asset), { recursive: true });
      writeFileSync(join(store, asset, "concept.png"), readFileSync(original));
    }
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store }] }));
    dashboard = await start();
  });

  after(() => dashboard?.server.kill());

  test("another request is answered while twelve pictures are being shrunk", async () => {
    const answered: string[] = [];
    const pictures = PICTURES.map((asset) =>
      small(asset).then(async (answer) => {
        assert.equal((await bytesOf(answer)).readUInt32BE(16), 170);
        answered.push(asset);
      }),
    );
    await Promise.race(pictures);
    await fetch(`${dashboard.base}/p/demo/api/projects`).then((answer) => answer.text());
    answered.push("projects");
    await Promise.all(pictures);
    assert.ok(answered.indexOf("projects") < PICTURES.length / 2, answered.join(" "));
  });

  test("a restarted server serves the kept picture without shrinking it again", async () => {
    dashboard.server.kill();
    const files = readdirSync(kept);
    assert.equal(files.length, PICTURES.length);
    const marked = Buffer.concat([readFileSync(join(kept, files[0] as string)), Buffer.from("kept")]);
    for (const file of files) writeFileSync(join(kept, file), marked);
    dashboard = await start();
    assert.ok((await bytesOf(await small("crate-0"))).equals(marked));
    assert.deepEqual(readdirSync(store).sort(), [...PICTURES].sort());
  });

  test("a replaced source is never answered with its old small picture, not even from the browser's copy", async () => {
    const first = await small("crate-1");
    const tag = { "If-None-Match": first.headers.get("etag") ?? "" };
    const old = await bytesOf(first);
    assert.equal(first.headers.get("cache-control"), "no-cache");
    assert.equal((await small("crate-1", tag)).status, 304);

    const source = join(store, "crate-1", "concept.png");
    const { atime, mtime } = statSync(source);
    const next = writePng(root, "next", 1024, 1024, () => [200, 30, 30, 255]);
    utimesSync(next, atime, mtime);
    renameSync(next, source);

    const answer = await small("crate-1", tag);
    assert.equal(answer.status, 200);
    assert.ok(!(await bytesOf(answer)).equals(old));
  });
});

test("the kept pictures stay within their size, and the oldest go first", () => {
  const folder = tempDir("kept-pictures");
  for (const [name, at] of [
    ["old", 1],
    ["middle", 2],
    ["new", 3],
  ] as const) {
    writeFileSync(join(folder, name), Buffer.alloc(100));
    utimesSync(join(folder, name), at, at);
  }
  keepWithin(folder, 250);
  assert.deepEqual(readdirSync(folder).sort(), ["middle", "new"]);
});
