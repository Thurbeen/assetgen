import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { GENERIC_PROJECT } from "../../src/project/index.ts";
import { createAsset } from "../../src/references/create.ts";
import { decideDirection, proposeDirection, readDirections, waiting } from "../../src/references/direction.ts";
import { MAX_REFERENCE_BYTES, representativeFrames } from "../../src/references/images.ts";
import {
  addReference,
  editReference,
  MAX_PINNED,
  readLibrary,
  referenceFile,
  removeReference,
} from "../../src/references/library.ts";
import { makeWorld } from "../runner/support.ts";
import { animatedGif, flatPng } from "./pictures.ts";

const by = "a person";
const RULES = { style: "Soft clay", palette: [], do: [], dont: [] };

test("a picture is kept as it came with its sha256, and its stills are clean PNGs", async () => {
  const { store } = makeWorld();
  const bytes = await sharp(await flatPng("#336699", 900))
    .withExif({ IFD0: { Copyright: "someone" } })
    .jpeg()
    .toBuffer();
  const entry = await addReference(store, { bytes, title: "  Blue  ", tags: ["Sea", "sea "], by });
  const { picture } = entry;
  assert.ok(picture);
  assert.deepEqual([entry.title, entry.kind, entry.state, entry.tags], ["Blue", "image", "draft", ["sea"]]);
  assert.equal(picture.type, "image/jpeg");
  assert.equal(picture.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(readFileSync(join(store, "_pipeline", "references", picture.file)), bytes);
  const still = await sharp(referenceFile(store, entry.id, "still-1.png")?.path).metadata();
  assert.deepEqual([still.format, still.width, still.exif], ["png", 512, undefined]);
  const again = await addReference(store, { bytes, title: "Other", by });
  assert.deepEqual([again.id, again.duplicate, readLibrary(store).length], [entry.id, true, 1]);
});

test("a GIF gives up to three frames that differ, the most typical first", async () => {
  const { store } = makeWorld();
  const { kind, picture } = await addReference(store, {
    bytes: await animatedGif(["#ff0000", "#00ff00", "#ffff00", "#0000ff"]),
    by,
  });
  assert.equal(kind, "gif");
  assert.equal(picture?.frames, 4);
  assert.equal(picture?.stills.length, 3);
  assert.equal(new Set(picture?.stills.map(({ sha256 }) => sha256)).size, 3);
  const sketch = (...values: number[]) => Uint8Array.from(values);
  assert.deepEqual(representativeFrames([sketch(0), sketch(10), sketch(200)], 2), [1, 2]);
  assert.deepEqual(representativeFrames([sketch(5), sketch(5)], 3), [0], "equal frames count once");
});

test("a file is judged by its bytes and its size, never by its name", async () => {
  const { store } = makeWorld();
  const refused = (bytes: Uint8Array, why: RegExp) => assert.rejects(addReference(store, { bytes, by }), why);
  await refused(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), /not a PNG, JPEG, WebP or GIF/);
  await refused(Buffer.from("<html><script>1</script>"), /not a PNG/);
  await refused(Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(40)]), /cannot be read/);
  await refused((await flatPng("#fff", 400)).subarray(0, 120), /cannot be read/);
  await refused(Buffer.alloc(MAX_REFERENCE_BYTES + 1), /the file is 20\.1 MB: at most 20 MB/);
  const blank = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: "#fff" } })
      .png()
      .toBuffer();
  await refused(await blank(9000, 8), /9000 × 8/);
  await refused(await blank(8000, 8000), /megapixels|pixel limit/);
  assert.deepEqual(readLibrary(store), []);
  assert.ok(!existsSync(join(store, "_pipeline", "references")), "nothing of a refused file is kept");
});

test("a text idea is a draft until it has its text and never leads, and going back to draft unpins a picture", async () => {
  const { store } = makeWorld();
  const idea = await addReference(store, { title: "Harbour at dusk", group: "Harbour", by });
  assert.deepEqual([idea.kind, idea.state, idea.picture], ["text", "draft", undefined]);
  await assert.rejects(editReference(store, idea.id, { state: "ready" }), /needs its text/);
  await assert.rejects(editReference(store, idea.id, { pinned: true }), /is a draft/);
  const ready = await editReference(store, idea.id, { note: "Lamps on wet stone", state: "ready" });
  assert.deepEqual([ready.state, ready.group], ["ready", "Harbour"]);
  await assert.rejects(editReference(store, idea.id, { pinned: true }), /only a picture can be pinned/);
  const picture = await addReference(store, { bytes: await flatPng("#445566"), state: "ready", pinned: true, by });
  assert.equal((await editReference(store, picture.id, { state: "draft" })).pinned, false);
  await removeReference(store, idea.id);
  assert.deepEqual(
    readLibrary(store).map(({ id }) => id),
    [picture.id],
  );
});

test("only a few entries lead: one pin too many is refused", async () => {
  const { store } = makeWorld();
  const pin = async (red: number) =>
    addReference(store, { bytes: await flatPng(`rgb(${red}, 0, 0)`), state: "ready", pinned: true, by });
  for (let at = 0; at < MAX_PINNED; at++) await pin(at);
  await assert.rejects(pin(MAX_PINNED), /unpin one first/);
});

test("a direction is a proposal until it is decided, and it is void once the pins change", async () => {
  const { store } = makeWorld();
  const first = await proposeDirection(store, RULES, "an agent");
  const second = await proposeDirection(store, { ...RULES, style: "Cut paper" }, "an agent");
  await assert.rejects(decideDirection(store, first.version, "confirmed", by), /does not wait for a decision/);
  const lamp = await addReference(store, { bytes: await flatPng("#ffcc66"), state: "ready", pinned: true, by });
  await assert.rejects(decideDirection(store, second.version, "confirmed", by), /pinned entries changed/);
  const third = await proposeDirection(store, RULES, "an agent");
  assert.deepEqual(third.references, [{ id: lamp.id, sha256: lamp.picture?.sha256 }]);
  await decideDirection(store, third.version, "confirmed", by);
  const versions = readDirections(store);
  assert.equal(versions.find(({ version }) => version === third.version)?.state, "confirmed");
  assert.equal(versions.filter(({ state }) => state === "confirmed").length, 1);
  assert.equal(waiting(versions), undefined);
});

test("changes made at the same time are all kept", async () => {
  const { store } = makeWorld();
  await Promise.all(Array.from({ length: 6 }, (_, at) => addReference(store, { note: `idea ${at}`, by })));
  assert.equal(readLibrary(store).length, 6);
});

test("a draft, an unknown entry, a taken name or a fourth picture is refused, and nothing is queued", async () => {
  const { store } = makeWorld();
  const asked = { id: "kettle", kind: "prop", prompt: "A kettle" };
  const create = (more: object) => createAsset(store, GENERIC_PROJECT, { ...asked, ...more });
  const draft = await addReference(store, { bytes: await flatPng("#111111"), title: "Rough", by });
  await assert.rejects(create({ entries: [draft.id] }), /Rough .* is a draft/);
  await assert.rejects(create({ entries: ["000000000000"] }), /no entry/);
  await assert.rejects(create({ kind: "castle" }), /castle/);
  await assert.rejects(create({ designs: 9 }), /designs/);
  await assert.rejects(create({ id: "../out" }), /name takes letters/);
  const four = await Promise.all(
    ["#200000", "#002000", "#000020", "#202020"].map(async (colour) =>
      addReference(store, { bytes: await flatPng(colour), state: "ready", by }),
    ),
  );
  await assert.rejects(create({ entries: four.map(({ id }) => id) }), /at most 3 pictures/);
  assert.ok(!existsSync(join(store, "kettle")));
  await create({ entries: [] });
  await assert.rejects(create({}), /kettle already exists/);
});
