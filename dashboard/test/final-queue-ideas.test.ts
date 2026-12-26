import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { readProposals } from "../../core/src/references/proposals-file.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { tempDir } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, lines, refusal, type Side } from "./command-support.ts";
import { drawnByHand } from "./ideas-store.ts";

const SESSION = ["--session", "evening chat"];
const STYLE = "Painted clay with soft edges";

type Row = { id: string; styles?: string[]; subject?: string };
type Idea = { id: string; used_by: { assets: string[]; links: { asset: string; by: string }[] } };
type Queued = {
  added: string;
  direction: { version: number; style: string } | null;
  linked: { asset: string; entries: string[] }[];
};

const queueing = (...rows: Row[]) => [
  "final",
  "queue",
  "--list",
  fileOf("list.json", { images: rows.map((row) => ({ kind: "prop", prompt: `A plain ${row.id}`, ...row })) }),
  ...["--max-cost", "1", "--revision", "a".repeat(40), "--hold", ...SESSION],
];
const queue = (at: Side, ...rows: Row[]) => answer<Queued>(at, ...queueing(...rows));

const queuedAsset = (at: Side, batch: string) => {
  const asset = readQueue(at.world.store).find((entry) => entry.batch.name === batch)?.batch.assets[0];
  assert.ok(asset);
  return asset;
};
const promptOf = ({ params }: ReturnType<typeof queuedAsset>) =>
  (params.final as { draws: { prompt: string }[] }).draws[0]?.prompt;

function confirmDirection(at: Side, style: string) {
  const { version } = answer<{ version: number }>(
    at,
    ...["direction", "propose", fileOf("rules.json", { style, palette: [], do: [], dont: [] })],
  );
  answer(at, "direction", "confirm", String(version), ...SESSION);
}

async function pictureFile(name: string, colour: string) {
  const file = join(tempDir("pictures"), name);
  writeFileSync(file, await flatPng(colour));
  return file;
}

const addIdea = (at: Side, ...given: string[]) => answer<Idea>(at, "idea", "add", ...given).id;
const usedBy = (at: Side, id: string) =>
  answer<{ entries: Idea[] }>(at, "idea", "list").entries.find((idea) => idea.id === id)?.used_by;

describe("final queue and the direction in force", () => {
  test("it shows the direction and records its version, and the prompt stays the same", () => {
    const at = emptyProject();
    const before = queue(at, { id: "lantern" });
    assert.equal(before.direction, null);
    assert.equal(queuedAsset(at, before.added).brief?.direction, undefined);
    assert.match(lines(at, ...queueing({ id: "lantern" })), /no direction is confirmed/);

    confirmDirection(at, STYLE);
    const after = queue(at, { id: "lantern" });
    assert.deepEqual(after.direction, { version: 1, style: STYLE });
    assert.equal(queuedAsset(at, after.added).brief?.direction, 1);
    assert.equal(promptOf(queuedAsset(at, after.added)), promptOf(queuedAsset(at, before.added)));
    assert.match(lines(at, ...queueing({ id: "lantern" })), new RegExp(`direction 1 is in force: ${STYLE}`));
  });
});

describe("a picture file given to final queue", () => {
  test("ties the asset to the idea it is the picture of, a draft too, and says who queued it", async () => {
    const at = emptyProject();
    const glass = await pictureFile("glass.png", "#207040");
    const idea = addIdea(at, glass, "--title", "Glass");
    const { linked } = queue(at, { id: "lantern", styles: [glass] });
    assert.deepEqual(linked, [{ asset: "lantern", entries: [idea] }]);
    assert.deepEqual(usedBy(at, idea), {
      directions: [],
      assets: ["lantern"],
      links: [{ asset: "lantern", by: "session evening chat" }],
    });
  });

  test("records nothing when it is no idea's picture", async () => {
    const at = emptyProject();
    const idea = addIdea(at, await pictureFile("glass.png", "#207040"), "--title", "Glass");
    const { linked } = queue(at, { id: "lantern", subject: await pictureFile("other.png", "#904020") });
    assert.deepEqual(linked, []);
    assert.deepEqual(usedBy(at, idea)?.assets, []);
    assert.deepEqual(readProposals(at.world.store), []);
  });

  test("adds to the ideas the asset is linked to already, and repeats none", async () => {
    const at = emptyProject();
    drawnByHand(at, "rope-coil");
    const glass = await pictureFile("glass.png", "#207040");
    const idea = addIdea(at, glass, "--title", "Glass");
    const rope = addIdea(at, "--title", "Rope", "--note", "Thick rope");
    answer(at, "asset", "link", "rope-coil", rope);
    queue(at, { id: "rope-coil", styles: [glass] });
    assert.deepEqual(queue(at, { id: "rope-coil", styles: [glass] }).linked, []);
    const agent = "session evening chat";
    assert.deepEqual(
      readProposals(at.world.store).map(({ asset, entries, proposed_by: by }) => [asset, entries, by === agent]),
      [
        ["rope-coil", [rope], false],
        ["rope-coil", [idea], true],
      ],
    );
    answer(at, "asset", "link", "rope-coil", idea);
    assert.deepEqual(
      readProposals(at.world.store).map(({ entries }) => entries),
      [[idea]],
      "asset link replaces every earlier link",
    );
  });

  test("links an asset whose earlier idea was removed since", async () => {
    const at = emptyProject();
    drawnByHand(at, "rope-coil");
    const rope = addIdea(at, "--title", "Rope", "--note", "Thick rope");
    answer(at, "asset", "link", "rope-coil", rope);
    answer(at, "idea", "remove", rope);
    const glass = await pictureFile("glass.png", "#207040");
    const idea = addIdea(at, glass, "--title", "Glass");
    assert.deepEqual(queue(at, { id: "rope-coil", styles: [glass] }).linked, [{ asset: "rope-coil", entries: [idea] }]);
  });

  test("queues nothing when the links cannot be read", async () => {
    const at = emptyProject();
    const glass = await pictureFile("glass.png", "#207040");
    addIdea(at, glass, "--title", "Glass");
    writeFileSync(join(at.world.store, "_pipeline", "proposals.json"), "{");
    refusal(at, ...queueing({ id: "lantern", styles: [glass] }));
    assert.deepEqual(readQueue(at.world.store), []);
  });
});
