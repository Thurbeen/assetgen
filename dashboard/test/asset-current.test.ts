import { shownIn } from "./command-support.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { parseManifestV2, parseQueueEntry } from "../../core/src/documents.ts";
import { board } from "../src/board.ts";
import { answer, lines, type Side, snapshot } from "./command-support.ts";
import { manifestOf, regenerate } from "./regenerate-support.ts";
import {
  type Shown,
  DOCUMENT,
  EVENTS,
  CHAT,
  fiveVersions,
  keep,
  followNewest,
  documentOf,
  lineOf,
  rowOf,
  scopeOf,
  outputsOf,
  readersOf,
} from "./asset-current-support.ts";

describe("a person keeps an older version of an asset as the current one", () => {
  let at: Side;
  before(() => {
    at = fiveVersions();
  });

  test("every reader gives the kept version, and the later ones stay with their files", () => {
    const before = snapshot(at.world.store);
    const newest = readersOf(at);
    assert.deepEqual([newest.line, newest.page, newest.regenerate], [[5], 5, 5]);
    assert.deepEqual(newest.list, outputsOf(at, 5));

    const changed = keep(at, 2);
    assert.deepEqual([changed.current, changed.was, changed.newer], [2, 5, [3, 4, 5]]);

    const [picture, model, still] = outputsOf(at, 2);
    assert.deepEqual(readersOf(at), {
      types: ["2d", "3d"],
      list: [picture, model, still],
      made_from: picture,
      run_list: picture,
      run_show: [model],
      sheet: [picture, still],
      line: [2],
      page: 2,
      regenerate: 2,
    });
    const card = board(scopeOf(at).config).assets.find(({ asset }) => asset === "lantern");
    assert.deepEqual([card?.model?.model, card?.model?.made_from], [model, picture], "the card on Assets");
    const { current, rounds, kept_version } = answer<Shown>(at, "run", "show", "lantern");
    assert.deepEqual([current.map(({ path }) => path), kept_version?.version], [[picture], 2]);
    assert.deepEqual(
      rounds.filter((round) => round.current).flatMap(({ images }) => images.map(({ path }) => path)),
      [picture],
    );
    assert.deepEqual(
      lineOf(at).versions.map(({ version }) => version),
      [1, 2, 3, 4, 5],
    );
    const after = snapshot(at.world.store);
    const { [DOCUMENT]: _document, [EVENTS]: _events, ...others } = after;
    const { [EVENTS]: _earlier, ...untouched } = before;
    assert.deepEqual(others, untouched, "only the document and the event log change");
  });

  test("the record names the person and the session, and the event log keeps each change", () => {
    const { kept_at, ...entry } = documentOf(at).assets.lantern ?? {};
    assert.deepEqual(entry, { version: 2, kept_by: "owner", session: "lamp-chat", was: 5 });
    assert.ok(Date.parse(String(kept_at)));
    assert.equal(documentOf(at).schema, 1);
    const last = JSON.parse(readFileSync(join(at.world.store, EVENTS), "utf8").trim().split("\n").at(-1) as string);
    assert.deepEqual(
      [last.type, last.subject, last.data],
      ["thurcast.asset.current", "lantern", { version: 2, was: 5, by: "owner, through session lamp-chat" }],
    );
  });

  test("the documents an earlier Thurcast knows still pass their closed schemas, and its store check passes", () => {
    parseManifestV2(manifestOf(at), "lantern");
    const queue = join(at.world.store, "_pipeline", "queue");
    for (const file of readdirSync(queue)) parseQueueEntry(JSON.parse(readFileSync(join(queue, file), "utf8")), file);
    answer(at, "store", "verify");
  });

  test("a later version does not move it, approving does not move it, and each answer names the other state", () => {
    regenerate(at, "lantern", "--comment", "a sixth", "--new-seed");
    assert.equal(lineOf(at).current, 2);
    const [round = ""] = Object.entries(manifestOf(at).rounds).find(([, { version }]) => version === 6) ?? [];
    const shown = shownIn(answer(at, "sheet", "asset", "lantern"), "shape", round);
    assert.match(
      lines(at, "review", "approve", "lantern", round, "shape", ...shown, ...CHAT),
      /approved[\s\S]*Version 2 is the current version of lantern: this review does not change that/,
    );
    const { versions, current } = lineOf(at);
    assert.deepEqual([current, versions.at(-1)?.state, versions[1]?.state], [2, "approved", "checked"]);
    assert.equal(lineOf(at).versions.length, 6);
  });

  test("--newest removes the entry, and every reader follows the newest again", () => {
    const changed = followNewest(at);
    assert.deepEqual([changed.current, changed.was], [6, 2]);
    assert.deepEqual(documentOf(at).assets, {});
    assert.deepEqual([rowOf(at).model?.endsWith(outputsOf(at, 6)[1] as string), lineOf(at).current], [true, 6]);
  });

  test("the text says what stays, what did not happen and how to go back", () => {
    const said = lines(at, "asset", "current", "lantern", "3", ...CHAT);
    assert.equal(
      said.trim(),
      [
        "lantern: Version 3 is current (was Version 6, the newest).",
        "Versions 4, 5 and 6 stay. Nothing was approved, deleted or run.",
        "Version 3 is checked, not approved.",
        "Back: thurcast asset current lantern --newest",
      ].join("\n"),
    );
    assert.match(
      lines(at, "asset", "versions", "lantern"),
      /current: Version 3 \(kept by owner, through session lamp-chat\)/,
    );
    const events = () => readFileSync(join(at.world.store, EVENTS), "utf8");
    const before = [documentOf(at), events()];
    keep(at, 3);
    assert.deepEqual([documentOf(at), events()], before, "keeping it again writes nothing");
    assert.match(
      lines(at, "asset", "current", "lantern", "--newest", ...CHAT),
      /^lantern: Version 6, the newest, is current \(was Version 3\)\.$/m,
    );
  });
});
