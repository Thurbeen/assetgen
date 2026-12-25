import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { addReference, LIBRARY_FILE, readLibrary } from "../../core/src/references/library.ts";
import { readProposals } from "../../core/src/references/proposals-file.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { readStated } from "../src/stated.ts";
import { answer, emptyProject, fileOf, lines, refusal, type Side, snapshot } from "./command-support.ts";

const LAMP = "1f0c2a9b7d3e";
const ROPE = "1f0c2b00aa11";
const GLASS = "5b1e9c40d2f7";
const SESSION = ["--session", "evening chat"];

type Listed = { entries: { id: string; short: string }[] };

function libraryOf(at: Side, ids: Record<string, string>) {
  const file = join(at.world.store, LIBRARY_FILE);
  const library = JSON.parse(readFileSync(file, "utf8")) as { entries: { id: string; title: string }[] };
  for (const entry of library.entries) entry.id = ids[entry.title] ?? entry.id;
  writeFileSync(file, JSON.stringify(library));
}

async function harbour() {
  const at = emptyProject();
  const { store } = at.world;
  const by = "owner";
  await addReference(store, { bytes: await flatPng("#aa5500"), title: "Street lamp", by });
  await addReference(store, { title: "Rope", note: "A coil of thick rope", by });
  await addReference(store, { bytes: await flatPng("#335577"), title: "Glass", by });
  libraryOf(at, { "Street lamp": LAMP, Rope: ROPE, Glass: GLASS });
  mkdirSync(join(store, "lantern"), { recursive: true });
  writeFileSync(join(store, "lantern", "manifest.json"), JSON.stringify({ id: "lantern", kind: "prop", rounds: {} }));
  return at;
}

const ideaIn = (at: Side, id: string) => readLibrary(at.world.store).find((idea) => idea.id === id);

describe("a short name stands for an idea's ID", () => {
  test("idea list prints the short name first, and its JSON holds the ID and the short name", async () => {
    const at = await harbour();
    assert.deepEqual(
      lines(at, "idea", "list")
        .trim()
        .split("\n")
        .map((line) => line.split("  ")[0]),
      ["1f0c2a", "1f0c2b", "5b1e"],
    );
    assert.deepEqual(
      answer<Listed>(at, "idea", "list").entries.map(({ id, short }) => [id, short]),
      [
        [LAMP, "1f0c2a"],
        [ROPE, "1f0c2b"],
        [GLASS, "5b1e"],
      ],
    );
  });

  test("the idea commands take it, and a stated decision is recorded with the full ID", async () => {
    const at = await harbour();
    answer(at, "idea", "edit", "5b1e", "--note", "Thick green glass");
    assert.equal(ideaIn(at, GLASS)?.note, "Thick green glass");
    for (const [verb, state, pinned] of [
      ["ready", "ready", false],
      ["pin", "ready", true],
      ["unpin", "ready", false],
      ["unready", "draft", false],
    ] as const) {
      answer(at, "idea", verb, "5b1e", ...SESSION);
      assert.deepEqual([ideaIn(at, GLASS)?.state, ideaIn(at, GLASS)?.pinned], [state, pinned], verb);
      assert.deepEqual(readStated(at.world.store).at(-1)?.named, [GLASS]);
    }
    assert.deepEqual(answer(at, "idea", "remove", "1f0c2b"), { removed: ROPE });
    assert.equal(ideaIn(at, ROPE), undefined);
  });

  test("the asset commands take it in links, wanted assets and new assets", async () => {
    const at = await harbour();
    const { store } = at.world;
    const linked = () => readProposals(store).find(({ asset }) => asset === "lantern")?.entries;
    answer(at, "asset", "link", "lantern", "--use", "1f0c2a", "--use", "5b1e", "--use", GLASS);
    assert.deepEqual(linked(), [LAMP, GLASS]);
    answer(at, "asset", "unlink", "lantern", "1f0c2a");
    assert.deepEqual(linked(), [GLASS]);
    answer(at, "asset", "link", fileOf("links.json", [{ asset: "lantern", entries: ["1f0c2b"] }]));
    assert.deepEqual(linked(), [ROPE]);

    const wanted = { name: "rope-coil", kind: "prop", prompt: "A coil of thick rope", entries: ["1f0c2b"] };
    answer(at, "asset", "propose", fileOf("rows.json", [{ ...wanted, subject: "1f0c2a" }]));
    const row = () => readProposals(store).find(({ name }) => name === "rope-coil");
    assert.deepEqual([row()?.entries, row()?.subject], [[LAMP, ROPE], LAMP]);
    answer(at, "asset", "edit-proposal", row()?.id ?? "", "--use", "1f0c2b", "--subject", "5b1e");
    assert.deepEqual([row()?.entries, row()?.subject], [[GLASS, ROPE], GLASS]);

    answer(at, "idea", "ready", "1f0c2a", "1f0c2b", ...SESSION);
    answer(at, ..."asset create lamp-post --kind prop --prompt Lamp --use 1f0c2b --subject 1f0c2a".split(" "));
    const brief = readQueue(store)[0]?.batch.assets[0]?.brief;
    assert.deepEqual([brief?.entries, brief?.subject], [[LAMP, ROPE], LAMP]);
  });

  test("an ambiguous one is refused with the ideas it matches, an unknown one as before, and nothing changes", async () => {
    const at = await harbour();
    const before = snapshot(at.world.store);
    for (const command of [
      ["idea", "edit", "1f0c", "--note", "Bent"],
      ["idea", "remove", "1f0c"],
      ["idea", "ready", "1f0c"],
      ["asset", "link", "lantern", "--use", "1f0c"],
      ["asset", "create", "lamp-post", "--kind", "prop", "--prompt", "Lamp", "--use", "1f0c"],
    ]) {
      const { error } = refusal(at, ...command);
      assert.match(error, /1f0c2a {2}Street lamp/, command.join(" "));
      assert.match(error, /1f0c2b {2}Rope/);
      assert.doesNotMatch(error, /Glass/);
    }
    assert.match(refusal(at, "idea", "remove", "beef").error, /no entry beef in the library/);
    assert.match(refusal(at, "idea", "remove", "5b1").error, /no entry 5b1 in the library/);
    assert.match(refusal(at, "asset", "link", "lantern", "--use", "beef").error, /no idea beef in the library/);
    assert.deepEqual(snapshot(at.world.store), before);
  });
});
