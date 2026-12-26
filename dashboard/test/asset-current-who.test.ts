import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { batch, stage } from "../../core/test/runner/support.ts";
import { ROUTES } from "../src/api.ts";
import { assetLine } from "../src/asset-line.ts";
import { answer, fileOf, refusal, type Side, snapshot, thurcast } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { made, only, queuedIn, regenerate } from "./regenerate-support.ts";
import {
  type Row,
  DOCUMENT,
  SECRET,
  CHAT,
  drawn,
  modelled,
  steps,
  withAPerson,
  keep,
  documentOf,
  rowOf,
  outputsOf,
  scopeOf,
} from "./asset-current-support.ts";

describe("who may make a version current, and which version", () => {
  let at: Side;
  let server: Awaited<ReturnType<typeof startDashboard>>;
  before(async () => {
    at = withAPerson(made(["lantern"], steps()));
    regenerate(at, "lantern", "--comment", "second", "--new-seed");
    const { batch: name } = answer<{ batch: string }>(at, "batch", "rerun", "lantern", "picture", "--set", "seed=9");
    assert.ok(name);
    server = await startDashboard(["--config", at.config], { env: at.world.env });
  });
  after(() => server.server.kill());

  const post = async (body: unknown, origin: Record<string, string>) => {
    const response = await fetch(`${server.base}/p/demo/api/asset-current`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Thurcast-Fleet": "1",
        "X-Thurcast-Secret": SECRET,
        Connection: "close",
        ...origin,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const nothingKept = () => assert.equal(existsSync(join(at.world.store, DOCUMENT)), false);

  test("an agent without a session, or a Fleet Task without the words of the person, is refused and nothing changes", () => {
    const alone = refusal(at, "asset", "current", "lantern", "1");
    assert.match(alone.error, /^only a person types this, in a terminal of their own: .*nothing changed/);
    const inATask = { ...at, world: { ...at.world, env: { ...at.world.env, FLEET_TASK: "lamp-task" } } };
    assert.match(refusal(inATask, "asset", "current", "lantern", "1").error, /needs --session NAME.*nothing changed$/);
    assert.match(
      refusal(inATask, "asset", "current", "lantern", "1", ...CHAT).error,
      /needs --words.*nothing changed$/,
    );
    nothingKept();
  });

  test("a version with no result, or that does not exist, is refused with the ones that have a result", () => {
    assert.match(
      refusal(at, "asset", "current", "lantern", "3", ...CHAT).error,
      /Version 3 of lantern has no result: Versions 1 and 2 have one/,
    );
    assert.match(
      refusal(at, "asset", "current", "lantern", "8", ...CHAT).error,
      /lantern has no Version 8: Versions 1 and 2 have a result/,
    );
    assert.equal(refusal(at, "asset", "current", "anvil", "1", ...CHAT).code, 1);
    for (const words of [["lantern"], ["lantern", "1", "--newest"], ["lantern", "first"]])
      assert.notEqual(thurcast(at, "asset", "current", ...words, ...CHAT).code, 0);
    nothingKept();
  });

  test("the route is for a person: an agent's call is refused in one line, and the page's one is recorded", async () => {
    const refused = await post({ asset: "lantern", version: 1 }, {});
    assert.equal(refused.status, 403);
    assert.match(String(refused.body.error), /^only a person .*$/);
    nothingKept();

    const kept = await post({ asset: "lantern", version: 1 }, { Origin: server.base });
    assert.deepEqual([kept.status, kept.body.current, kept.body.by], [200, 1, "owner"], JSON.stringify(kept.body));
    assert.equal(documentOf(at).assets.lantern?.session, undefined);
    const board = await (await fetch(`${server.base}/p/demo/api/board`, { headers: { Connection: "close" } })).json();
    assert.equal((board as { assets: Row[] }).assets[0]?.picture, outputsOf(at, 1)[0]);

    const back = await post({ asset: "lantern", newest: true }, { Origin: server.base });
    assert.deepEqual([back.status, back.body.current], [200, 2]);
    assert.equal((await post({ asset: "lantern" }, { Origin: server.base })).status, 400);
  });

  test("a queued batch keeps its inputs, and only a new version starts from the kept one", () => {
    const planned = regenerate(at, "lantern", "--comment", "third", "--from", "shape", "--new-seed", "--dry-run");
    assert.equal(only(planned.assets).from_version, 2);
    const queue = snapshot(join(at.world.store, "_pipeline", "queue"));
    const names = queuedIn(at).map(({ name }) => name);
    keep(at, 1);
    assert.deepEqual(snapshot(join(at.world.store, "_pipeline", "queue")), queue);
    assert.deepEqual(
      queuedIn(at).map(({ name }) => name),
      names,
    );
    const again = regenerate(at, "lantern", "--comment", "third", "--from", "shape", "--new-seed", "--dry-run");
    assert.equal(only(again.assets).from_version, 1);
    assert.equal(answer<{ params: { seed: number } }>(at, "batch", "rerun-params", "lantern", "shape").params.seed, 1);
  });
});

test("a kept version that holds no model shows none, and a step it lacks is not taken from a later one", () => {
  const at = made(["lantern"], [stage("picture", { params: drawn })]);
  const both = [
    stage("picture", { params: { ...drawn, seed: 2 } }),
    stage("shape", { needs: ["picture"], params: modelled, placement: "cpu" as const }),
  ];
  answer(at, "batch", "add", fileOf("two.json", batch(at.world, "props-2", ["lantern"], both, { round: "r2" })));
  answer(at, "batch", "run", "props-2");
  assert.ok(rowOf(at).model);
  keep(at, 1);
  const row = rowOf(at);
  assert.deepEqual([row.model, row.types], [undefined, ["2d"]]);
  assert.match(
    refusal(at, "batch", "rerun-params", "lantern", "shape").error,
    /Version 1 of lantern, its current version, has no produced shape/,
  );
});

test("one asset's readers open its manifest and the document, and no manifest of another batch", () => {
  const picture = [stage("picture", { params: drawn })];
  const at = made(["lantern"], picture);
  const others = batch(at.world, "props-2", ["anvil", "oil-lamp"], picture);
  answer(at, "batch", "add", fileOf("others.json", others));
  answer(at, "batch", "run", "props-2");
  keep(at, 1);
  const scope = scopeOf(at);
  const readFile = fs.readFileSync;
  const read: string[] = [];
  mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
    read.push(String(args[0]));
    return readFile(...args);
  });
  syncBuiltinESMExports();
  try {
    assetLine(scope, "lantern");
    ROUTES["GET /api/asset-steps"](scope, { asset: "lantern" });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  const manifests = new Set(read.filter((path) => path.endsWith("manifest.json")));
  assert.deepEqual([...manifests], [join(at.world.store, "lantern", "manifest.json")]);
  assert.ok(read.includes(join(at.world.store, DOCUMENT)));
});
