import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { GENERIC_PROJECT } from "../../src/project/index.ts";
import { createAsset } from "../../src/references/create.ts";
import {
  decideDirection,
  proposeDirection,
  readDirections,
  rulesText,
  waiting,
} from "../../src/references/direction.ts";
import { MAX_REFERENCE_BYTES, representativeFrames } from "../../src/references/images.ts";
import {
  addReference,
  editReference,
  MAX_PINNED,
  readLibrary,
  referenceFile,
  removeReference,
  renameGroup,
} from "../../src/references/library.ts";
import { promptTokens } from "../../src/workers/klein/length.ts";
import { addToQueue, readQueue } from "../../src/runner/queue.ts";
import { batch, makeWorld, stage } from "../runner/support.ts";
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

test("a half-made asset folder does not take the name, and a taken batch name leaves no folder", async () => {
  const world = makeWorld();
  const { store } = world;
  const asked = { kind: "prop", prompt: "A kettle" };
  mkdirSync(join(store, "kettle", "references"), { recursive: true });
  writeFileSync(join(store, "kettle", "references", "left-over.png"), "");
  assert.equal((await createAsset(store, GENERIC_PROJECT, { ...asked, id: "kettle" })).batch, "previews-kettle");
  await addReference(store, { bytes: await flatPng("#aa5500"), state: "ready", by });
  addToQueue(store, batch(world, "previews-lamp", ["other"], [stage("concept")]));
  const entries = readLibrary(store).map(({ id }) => id);
  await assert.rejects(createAsset(store, GENERIC_PROJECT, { ...asked, id: "lamp", entries }), /previews-lamp/);
  assert.ok(!existsSync(join(store, "lamp")));
  mkdirSync(join(store, "anvil"));
  writeFileSync(join(store, "anvil", "manifest.json"), "{}");
  await assert.rejects(createAsset(store, GENERIC_PROJECT, { ...asked, id: "anvil" }), /anvil already exists/);
  writeFileSync(join(store, "notes.txt"), "");
  await assert.rejects(createAsset(store, GENERIC_PROJECT, { ...asked, id: "notes.txt" }), /notes.txt already exists/);
});

test("a prompt or a direction longer than the image model reads is refused, never cut short", async () => {
  const { store } = makeWorld();
  const long = Array.from({ length: 12 }, (_, at) => `rule ${at} ${"about the shape of every part ".repeat(5)}`);
  await assert.rejects(proposeDirection(store, { ...RULES, do: long }, by), /shorten/);
  await assert.rejects(proposeDirection(store, { ...RULES, style: "  " }, by), /style/);
  const wordy = await addReference(store, {
    bytes: await flatPng("#aa5500"),
    note: "warm light on old copper ".repeat(75),
    state: "ready",
    by,
  });
  const asked = { id: "kettle", kind: "prop", prompt: "A kettle", entries: [wordy.id] };
  await assert.rejects(createAsset(store, GENERIC_PROJECT, asked), /shorten/);
  assert.deepEqual(readQueue(store), []);
});

test("the longest direction that can be confirmed still draws every kind from three noted pictures", async () => {
  const { store } = makeWorld();
  for (const colour of ["#aa0000", "#00aa00", "#0000aa"])
    await addReference(store, {
      bytes: await flatPng(colour),
      note: "the worn edges and soft highlights",
      state: "ready",
      pinned: true,
      by,
    });
  const rule =
    "wide flat areas of one warm tone beside small areas of one cold tone, with soft worn edges and no outline";
  const rulesOf = (count: number) => ({ ...RULES, do: Array.from({ length: count }, () => rule) });
  let longest = 0;
  while (promptTokens(rulesText(rulesOf(longest + 1))) <= 190) longest++;
  const { version } = await proposeDirection(store, rulesOf(longest), by);
  await assert.rejects(proposeDirection(store, rulesOf(longest + 1), by), /shorten/);
  const versions = readDirections(store);
  assert.deepEqual([versions.length, waiting(versions)?.version], [1, version]);
  await decideDirection(store, version, "confirmed", by);
  for (const kind of Object.keys(GENERIC_PROJECT.kinds))
    await createAsset(store, GENERIC_PROJECT, { id: `a-${kind}`, kind, prompt: "A round knight with a small shield" });
});

test("capitals, line breaks and other scripts count for more than plain words", () => {
  assert.ok(promptTokens("KETTLE ANVIL RUSTY") > promptTokens("kettle anvil rusty"));
  assert.ok(promptTokens("a\n\n\nb") > promptTokens("a b"));
  assert.ok(promptTokens("夕暮れの港") >= 5);
});

test("an entry put back to draft no longer leads new assets, though the direction names it", async () => {
  const { store } = makeWorld();
  const lamp = await addReference(store, { bytes: await flatPng("#ffcc66"), state: "ready", pinned: true, by });
  const { version } = await proposeDirection(store, RULES, by);
  await decideDirection(store, version, "confirmed", by);
  await editReference(store, lamp.id, { state: "draft" });
  const created = await createAsset(store, GENERIC_PROJECT, { id: "kettle", kind: "prop", prompt: "A kettle" });
  assert.deepEqual([created.direction, created.entries], [version, []]);
});

test("an asset needs a store the runner owns", async () => {
  const { store } = makeWorld({ initialised: false });
  mkdirSync(store, { recursive: true });
  await assert.rejects(createAsset(store, GENERIC_PROJECT, { id: "kettle", kind: "prop", prompt: "A kettle" }), /init/);
});

test("an agent renames a group of drafts, never one that holds a ready entry", async () => {
  const { store } = makeWorld();
  const { id } = await addReference(store, { note: "Fog", group: "Harbour", by });
  assert.deepEqual(await renameGroup(store, "Harbour", "Port", { draftsOnly: true }), { group: "Port", entries: 1 });
  await editReference(store, id, { state: "ready" });
  await assert.rejects(renameGroup(store, "Port", "", { draftsOnly: true }), /only a person/);
  assert.equal(readLibrary(store)[0]?.group, "Port");
});
