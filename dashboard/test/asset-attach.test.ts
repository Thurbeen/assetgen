import assert from "node:assert/strict";
import fs, { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import { parseManifestV2, parseQueueEntry } from "../../core/src/documents.ts";
import { type AssetLine, assetLine } from "../src/asset-line.ts";
import { CHAT, rowOf, scopeOf, SECRET, withAPerson } from "./asset-current-support.ts";
import { answer, lines, refusal, type Side, snapshot } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { addStyleTest, storeOfVersions, STYLE_TEST } from "./version-store.ts";

const ATTACHED = join("_pipeline", "attached.json");
const WORDS = join("_pipeline", "stated-decisions.jsonl");
const REASON = "the violet glass test that led to the new style";
const BECAUSE = ["--reason", REASON];
const OTHER_ASSETS = 500;

describe("a result made under another name is attached to an asset", () => {
  let at: Side;
  const attach = (...words: string[]) => answer(at, "asset", "attach", "lantern", ...words, ...BECAUSE, ...CHAT);
  const lineOf = (asset = "lantern") => answer<AssetLine>(at, "asset", "versions", asset);
  const documentOf = () => JSON.parse(readFileSync(join(at.world.store, ATTACHED), "utf8"));
  const nothingAttached = () => assert.equal(existsSync(join(at.world.store, ATTACHED)), false);
  const inATask = () => ({ ...at, world: { ...at.world, env: { ...at.world.env, FLEET_TASK: "lamp-task" } } });

  before(async () => {
    at = withAPerson(await storeOfVersions());
    await addStyleTest(at.world);
  });
  beforeEach(() => {
    for (const file of [ATTACHED, WORDS]) rmSync(join(at.world.store, file), { force: true });
  });

  test("only the new document changes, and the list picture and the current version stay", () => {
    const before = snapshot(at.world.store);
    const row = rowOf(at);
    const { current } = lineOf();
    attach(STYLE_TEST, "1");
    const { [ATTACHED]: _document, ...others } = snapshot(at.world.store);
    assert.deepEqual(others, before);
    assert.deepEqual([rowOf(at), lineOf().current], [row, current]);
    const { attached_at, ...entry } = documentOf().assets.lantern[0];
    assert.ok(Date.parse(attached_at));
    assert.deepEqual(entry, {
      from: STYLE_TEST,
      version: 1,
      reason: REASON,
      attached_by: "owner, through session lamp-chat",
    });
  });

  test("it sits between the versions made before and after it, with its origin and its reason", () => {
    attach(STYLE_TEST, "1");
    const { versions, attached } = lineOf();
    assert.deepEqual(
      versions.map(({ version }) => version),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      attached.map(({ from, version, reason, after }) => ({ from, version, reason, after })),
      [{ from: STYLE_TEST, version: 1, reason: REASON, after: 2 }],
    );
    assert.equal(attached[0]?.made?.state, "checked");
    assert.match(attached[0]?.made?.results.at(-1)?.tries[0]?.path ?? "", /^lantern-style-test\/shape\/r1\//);
    assert.deepEqual(
      lineOf(STYLE_TEST).shown_on.map(({ asset, version }) => ({ asset, version })),
      [{ asset: "lantern", version: 1 }],
    );
    const said = lines(at, "asset", "versions", "lantern");
    assert.match(said, /5 versions · 1 attached/);
    assert.match(
      said,
      /2 [\s\S]*Attached +14 Dec +checked[\s\S]*made as lantern-style-test, Version 1, on 14 Dec · attached on \d+ \w+ by owner, through session lamp-chat because "the violet glass test[\s\S]*\n {2}3 /,
    );
    assert.match(lines(at, "asset", "versions", STYLE_TEST), /also shown on lantern/);
  });

  test("with no version it attaches every one that has a result, and a second time changes nothing", () => {
    attach("anvil");
    assert.deepEqual(
      lineOf().attached.map(({ from, version, after }) => [from, version, after]),
      [
        ["anvil", 1, null],
        ["anvil", 2, null],
        ["anvil", 3, null],
      ],
    );
    const document = documentOf();
    attach("anvil");
    attach("anvil", "2");
    assert.deepEqual(documentOf(), document);
  });

  test("the answer says what did not happen and how to go back, and detach takes only the link away", () => {
    const before = snapshot(at.world.store);
    const said = lines(at, "asset", "attach", "lantern", STYLE_TEST, "1", ...BECAUSE, ...CHAT);
    assert.equal(
      said.trim(),
      [
        "lantern: Version 1 of lantern-style-test is attached.",
        "Nothing was copied, moved or approved.",
        "Back: thurcast asset detach lantern lantern-style-test 1",
      ].join("\n"),
    );
    attach("anvil");
    assert.match(
      lines(at, "asset", "detach", "lantern", "anvil", "2", ...CHAT),
      /^lantern: Version 2 of anvil is detached\.\nNothing was copied, moved or approved\.$/m,
    );
    answer(at, "asset", "detach", "lantern", "anvil", ...CHAT);
    answer(at, "asset", "detach", "lantern", STYLE_TEST, ...CHAT);
    const { [ATTACHED]: _document, ...others } = snapshot(at.world.store);
    assert.deepEqual([others, documentOf().assets], [before, {}]);
  });

  test("a damaged document hides the attached results with the reason, and stops nothing else", async () => {
    attach(STYLE_TEST, "1");
    const dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    try {
      for (const damaged of ['{"schema": 1, "assets": {', '{"schema": 2, "assets": {}}']) {
        writeFileSync(join(at.world.store, ATTACHED), damaged);
        const line = lineOf();
        assert.deepEqual([line.versions.length, line.attached, line.shown_on], [5, [], []]);
        assert.match(line.attached_not_read ?? "", /attached\.json/);
        assert.match(lines(at, "asset", "versions", "lantern"), /attached results not read: .*attached\.json/);
        assert.equal(answer<{ current: number }>(at, "asset", "current", "lantern", "3", ...CHAT).current, 3);
        answer(at, "asset", "current", "lantern", "--newest", ...CHAT);
        assert.equal((await fetch(`${dashboard.base}/p/demo/api/summary`)).status, 200);
        assert.match(refusal(at, "asset", "detach", "lantern", STYLE_TEST, ...CHAT).error, /attached\.json/);
        assert.equal(readFileSync(join(at.world.store, ATTACHED), "utf8"), damaged);
      }
    } finally {
      dashboard.server.kill();
    }
  });

  test("itself, an unknown asset or version, no result, no reason and nobody who decided are refused", () => {
    const refused = (words: string[], reason: RegExp) =>
      assert.match(refusal(at, "asset", "attach", "lantern", ...words).error, reason, words.join(" "));
    refused(["lantern", "1", ...BECAUSE, ...CHAT], /lantern cannot be attached to itself; nothing changed/);
    refused(["kettle", "1", ...BECAUSE, ...CHAT], /no asset kettle/);
    refused([STYLE_TEST, "8", ...BECAUSE, ...CHAT], /lantern-style-test has no Version 8: Version 1 has a result/);
    refused([STYLE_TEST, "2", ...BECAUSE, ...CHAT], /Version 2 of lantern-style-test has no result: Version 1 has one/);
    refused([STYLE_TEST, "1", ...CHAT], /needs --reason/);
    refused([STYLE_TEST, "1", "--reason", "  ", ...CHAT], /needs --reason/);
    refused([STYLE_TEST, "1", ...BECAUSE], /^only a person types this/);
    assert.match(refusal(at, "asset", "attach", "kettle", STYLE_TEST, ...BECAUSE, ...CHAT).error, /no asset kettle/);
    assert.match(
      refusal(inATask(), "asset", "attach", "lantern", STYLE_TEST, ...BECAUSE, ...CHAT).error,
      /needs --words.*nothing changed$/,
    );
    nothingAttached();
    attach(STYLE_TEST, "1");
    for (const words of [["anvil"], [STYLE_TEST, "2"]])
      assert.match(refusal(at, "asset", "detach", "lantern", ...words, ...CHAT).error, /is not attached to lantern/);
    assert.match(refusal(at, "asset", "detach", "lantern", STYLE_TEST).error, /^only a person types this/);
    assert.equal(documentOf().assets.lantern.length, 1);
  });

  test("in a Fleet Task the words of the person are recorded beside it", () => {
    const said = ["--session", "lamp-chat", "--words", "put the violet one there"];
    answer(inATask(), "asset", "attach", "lantern", STYLE_TEST, "1", ...BECAUSE, ...said);
    const by = "owner, through Fleet Task lamp-task, session lamp-chat";
    assert.equal(documentOf().assets.lantern[0].attached_by, by);
    const { at: _when, ...stated } = JSON.parse(readFileSync(join(at.world.store, WORDS), "utf8"));
    assert.deepEqual(stated, {
      by,
      decision: "asset attach",
      named: ["lantern", STYLE_TEST],
      words: "put the violet one there",
    });
  });

  test("an attached result is never current, and a regenerate does not start from it", () => {
    attach(STYLE_TEST, "1");
    assert.match(refusal(at, "asset", "current", "lantern", `${STYLE_TEST}@1`, ...CHAT).error, /is not a version/);
    assert.match(refusal(at, "asset", "current", "lantern", "6", ...CHAT).error, /has no Version 6/);
    assert.equal(lineOf().current, 5);
  });

  test("an earlier Thurcast still reads the other documents of the store, and its check passes", () => {
    attach(STYLE_TEST, "1");
    const { store } = at.world;
    parseManifestV2(JSON.parse(readFileSync(join(store, "lantern", "manifest.json"), "utf8")), "lantern");
    const queue = join(store, "_pipeline", "queue");
    for (const file of readdirSync(queue)) parseQueueEntry(JSON.parse(readFileSync(join(queue, file), "utf8")), file);
    answer(at, "store", "verify");
  });

  test("an attached result that cannot be read stays on the line, says so, and can be detached", () => {
    attach(STYLE_TEST, "1");
    const manifest = join(at.world.store, STYLE_TEST, "manifest.json");
    const recorded = readFileSync(manifest);
    writeFileSync(manifest, "not a manifest");
    try {
      const { attached, versions } = lineOf();
      assert.deepEqual([versions.length, attached[0]?.made], [5, null]);
      assert.match(attached[0]?.not_read ?? "", /manifest\.json/);
      assert.match(lines(at, "asset", "versions", "lantern"), /not read/);
      answer(at, "asset", "detach", "lantern", STYLE_TEST, "1", ...CHAT);
      assert.deepEqual(documentOf().assets, {});
    } finally {
      writeFileSync(manifest, recorded);
    }
  });

  test("two versions are compared by their previews when one of them is attached", () => {
    attach(STYLE_TEST, "1");
    const found = answer<{ not_compared: string; steps: unknown[]; b: { version: number; from: string } }>(
      at,
      "asset",
      "compare",
      "lantern",
      "2",
      `${STYLE_TEST}@1`,
    );
    assert.deepEqual([found.b.from, found.b.version], [STYLE_TEST, 1]);
    assert.equal(found.not_compared, "made under another name");
    assert.match(
      lines(at, "asset", "compare", "lantern", "2", `${STYLE_TEST}@1`),
      /lantern-style-test · Version 1[\s\S]*not compared: made under another name[\s\S]*sheet {2}\//,
    );
    assert.match(refusal(at, "asset", "compare", "lantern", "2", "anvil@1").error, /is not attached to lantern/);
  });

  describe("the route", () => {
    let server: Awaited<ReturnType<typeof startDashboard>>;
    before(async () => {
      server = await startDashboard(["--config", at.config], { env: at.world.env });
    });
    after(() => server.server.kill());

    const detach = async (origin: Record<string, string>) => {
      const response = await fetch(`${server.base}/p/demo/api/asset-detach`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Thurcast-Fleet": "1",
          "X-Thurcast-Secret": SECRET,
          Connection: "close",
          ...origin,
        },
        body: JSON.stringify({ asset: "lantern", from: STYLE_TEST, version: 1 }),
      });
      return { status: response.status, body: (await response.json()) as { error?: string } };
    };

    test("refuses an agent's call in one line, and detaches for the page", async () => {
      attach(STYLE_TEST, "1");
      const refused = await detach({});
      assert.equal(refused.status, 403);
      assert.match(refused.body.error ?? "", /^only a person .*$/);
      assert.equal(documentOf().assets.lantern.length, 1);
      assert.equal((await detach({ Origin: server.base })).status, 200);
      assert.deepEqual(documentOf().assets, {});
    });
  });
});

test("the line of an asset with two origins reads three manifests in a store of 500", async () => {
  const at = await storeOfVersions(OTHER_ASSETS);
  rmSync(join(at.world.store, "_pipeline", "queue", "props-lantern.json"));
  answer(at, "asset", "attach", "lantern", "anvil", "1", ...BECAUSE, ...CHAT);
  answer(at, "asset", "attach", "lantern", "teapot", ...BECAUSE, ...CHAT);
  const scope = scopeOf(at);
  const readFile = fs.readFileSync;
  const read: string[] = [];
  mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
    read.push(String(args[0]));
    return readFile(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(assetLine(scope, "lantern").attached.length, 2);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    [...new Set(read.filter((path) => path.endsWith("manifest.json")))].sort(),
    ["anvil", "lantern", "teapot"].map((asset) => join(at.world.store, asset, "manifest.json")),
  );
});
