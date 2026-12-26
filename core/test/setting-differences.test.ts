import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import type { Manifest, StageRecord } from "../src/documents.ts";
import { settingDifferences } from "../src/setting-differences.ts";
import { styleReferences, withReferenceClauses } from "../src/workers/klein/style.ts";
import { versionLine } from "../src/version-line.ts";

type Settings = Record<string, unknown>;
type Files = Record<string, string>;

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
const processorMs = (since: NodeJS.CpuUsage) => {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
};
const words = (count: number, name = "word") =>
  Array.from({ length: count }, (_, index) => `${name}${index}`).join(" ");
const differencesOf = (old: Settings, now: Settings, files: [Files, Files] = [{}, {}]) =>
  settingDifferences(old, now, ...files).list.map(({ build }) => build());
const said = (...asked: Parameters<typeof differencesOf>) => differencesOf(...asked).map(({ text }) => text);
const drawing = (...draws: Settings[]) => ({
  seed: 41,
  draws: draws.map((draw) => ({ output: "final.png", prompt: "a brass lantern", references: [], ...draw })),
});

describe("the words of a text", () => {
  test("three words changed in three places of a long prompt are the only words listed", () => {
    const old = words(400);
    const now = old.replace("word10 ", "brass ").replace("word200 ", "iron ").replace("word390 ", "glass ");
    assert.deepEqual(said(drawing({ prompt: old }), drawing({ prompt: now })), [
      "prompt + “brass”, “iron”, “glass” − “word10”, “word200”, “word390”",
    ]);
  });

  test("a prompt rewritten for the most part reads new prompt, with its first words", () => {
    const [change] = differencesOf(drawing({ prompt: words(40) }), drawing({ prompt: `An anvil ${words(38, "new")}` }));
    assert.equal(change?.what, "rewritten");
    assert.match(change?.text ?? "", /^new prompt “An anvil new0 .{1,80}” and \d+ more words$/);
  });

  test("a long run of new words is cut, and the rest is counted", () => {
    const [change] = differencesOf({ prompt: words(100) }, { prompt: `${words(100)} ${words(50, "more")}` });
    assert.ok(change?.what === "words");
    const shown = change.added.join(" ").split(" ").length;
    assert.equal(shown + (change.more_added ?? 0), 50);
    assert.ok(change.text.length < 120, change.text);
  });

  test("a text that differs only in its line breaks says so", () => {
    assert.deepEqual(said({ prompt: "a brass lantern" }, { prompt: "a brass\nlantern" }), [
      "prompt: only spaces or line breaks differ",
    ]);
  });

  test("a text too long to match word by word is never called new", () => {
    const old = `first ${words(1500)} last`;
    const [change] = differencesOf({ notes: old }, { notes: `start ${words(1500)} end` });
    assert.equal(change?.text, "notes + “start”, “end” − “first”, “last”");
    const turned = differencesOf({ notes: `${old} one two` }, { notes: `two ${old} one` });
    assert.equal(turned[0]?.what, "order");
  });

  test("words that only moved read as another order", () => {
    assert.deepEqual(said({ prompt: "a tall brass lantern" }, { prompt: "a brass tall lantern" }), [
      "prompt: another order",
    ]);
  });

  test("a value with a line break stays on one line", () => {
    assert.deepEqual(said({}, { prompt: "a brass\nlantern" }), ["prompt not set → a brass lantern"]);
  });
});

describe("lists and objects", () => {
  test("a setting inside an object or a list is named by its path", () => {
    const old = { sampler: { cfg: 3 }, stops: [{ at: 1 }, { at: 2 }], sizes: [512, 1024] };
    const now = { sampler: { cfg: 4 }, stops: [{ at: 1 }, { at: 5 }], sizes: [512, 2048] };
    assert.deepEqual(said(old, now), ["sampler.cfg 3 → 4", "sizes + “2048” − “1024”", "stops.1.at 2 → 5"]);
  });

  test("with several draws each field names its picture, and an added draw is counted", () => {
    const [front, back] = [{ output: "front.png" }, { output: "back.png", prompt: "a lantern seen from the back" }];
    const now = { ...back, prompt: "a lantern seen from behind", seed: 7 };
    assert.deepEqual(said(drawing(front, back), drawing(front, now)), [
      "prompt of back.png + “behind” − “the back”",
      "draw seed of back.png not set → 7",
    ]);
    assert.deepEqual(said(drawing(front), drawing(front, back)), ["draws: + 1"]);
    assert.deepEqual(said(drawing(front, back), drawing(back, front)), ["draws: another order"]);
  });

  test("a value that is absent, empty or of another kind never prints as raw text", () => {
    assert.deepEqual(said({}, { options: {} }), ["options not set → no entries"]);
    assert.deepEqual(said({ options: "none" }, { options: [{ at: 1 }] }), ["options none → list of 1"]);
    assert.deepEqual(said({}, { options: { at: 1 } }), ["options.at not set → 1"]);
    assert.deepEqual(said({}, { constructor: 1 }), ["constructor not set → 1"]);
    assert.deepEqual(said({ size: 1 }, { size: "1" }), ["size 1 → “1”"]);
    assert.deepEqual(said({ size: [1] }, { size: { at: 1 } }), ["size list of 1 → 1 entry"]);
    assert.deepEqual(said({ size: [1, null] }, { size: ["1", "null"] }), ['size + “"1"”, “"null"” − “1”, “null”']);
  });

  test("a sentence put before the others in a list is one added entry", () => {
    const old = ["clean the mesh", "bake the light"];
    assert.deepEqual(said({ notes: old }, { notes: ["check the scale", ...old] }), ["notes: + 1"]);
    assert.deepEqual(said({ notes: old }, { notes: ["check the scale", "clean the mesh"] }), ["notes: + 1, − 1"]);
    assert.deepEqual(said({ notes: old }, { notes: old.toReversed() }), ["notes: another order"]);
    assert.deepEqual(said({ notes: old }, { notes: ["clean the mesh", "bake the light twice"] }), [
      "notes.1 + “twice”",
    ]);
  });

  test("a long word that changed only at its end shows that end", () => {
    const start = `/${"folder/".repeat(20)}`;
    const texts = [
      ...said({ files: [`${start}a.png`] }, { files: [`${start}b.png`] }),
      ...said({ prompt: `see the page ${start}a.png` }, { prompt: `see the page ${start}b.png` }),
    ];
    for (const text of texts) assert.match(text, /b\.png” − .*a\.png”$/);
  });

  test("an empty text is named, and a space at an end can be seen", () => {
    assert.deepEqual(said({ negative: "a brass lantern" }, { negative: "" }), ["negative a brass lantern → empty"]);
    assert.deepEqual(said({ tag: " x" }, { tag: "x" }), ["tag “ x” → x"]);
  });

  test("two long values with the same start show where they part", () => {
    const start = `/${"folder/".repeat(20)}`;
    assert.match(
      said({ file: `${start}lantern.png` }, { file: `${start}anvil.png` })[0] ?? "",
      /lantern\.png → .*anvil\.png$/,
    );
  });
});

describe("style pictures", () => {
  const styled = (...references: string[]) => drawing({ references });

  test("one picture swapped is one added and one removed", () => {
    const [a, b, c] = ["a", "b", "c"].map((name) => `references/${hashOf(name)}.png`) as [string, string, string];
    assert.deepEqual(said(styled(a, b), styled(a, c)), ["style pictures: + 1, − 1"]);
    assert.deepEqual(said(styled(a, b), styled(b, a)), ["style pictures: another order"]);
  });

  test("a renamed picture is no change, and another picture under the same name is", () => {
    const files = (name: string, content: string): Files => ({ [name]: hashOf(content) });
    const same = [files("references/a.png", "a"), files("references/b.png", "a")] as [Files, Files];
    assert.deepEqual(said(styled("references/a.png"), styled("references/b.png"), same), []);
    const other = [files("references/a.png", "a"), files("references/a.png", "b")] as [Files, Files];
    assert.deepEqual(said(styled("references/a.png"), styled("references/a.png"), other), ["style pictures: + 1, − 1"]);
    const oneSide = [{}, files("references/a.png", "a")] as [Files, Files];
    assert.deepEqual(said(styled("references/a.png"), styled("references/a.png"), oneSide), []);
  });
});

describe("pictures that may be the subject", () => {
  const swapped = ["reference pictures: + 1, − 1"];

  test("a picked design is not called a style picture", () => {
    const redrawn = (design: string) => drawing({ references: [design, "references/a.png"] });
    assert.deepEqual(said(redrawn("concept/design-1.png"), redrawn("concept/design-2.png")), swapped);
    const [first, last] = [
      ["concept/d.png", "references/a.png"],
      ["references/a.png", "concept/d.png"],
    ];
    assert.deepEqual(said(drawing({ references: first }), drawing({ references: last })), [
      "reference pictures: another order",
    ]);
  });

  test("a subject kept beside the style pictures is not called one", () => {
    const image = (name: string) => ({ name: `references/${name}.png`, file: "", sha256: "", note: "" });
    const redrawn = (subject: string) => {
      const drawn = {
        subjectImage: { ...image(subject), colours: [] },
        styleImages: [{ ...image("style"), takes: [] }],
      };
      const prompt = withReferenceClauses("a brass lantern", drawn);
      return drawing({ prompt, references: Object.keys(styleReferences(drawn)) });
    };
    assert.deepEqual(said(redrawn("one"), redrawn("two")), swapped);
  });
});

describe("in the line of versions", () => {
  type Step = { params: Settings; outputs: string[]; inputs?: Files };
  const recordOf = (round: string, stage: string, { params, outputs, inputs = {} }: Step): StageRecord => ({
    state: "checked",
    job_key: hashOf(`${round}/${stage}`),
    inputs,
    params,
    tool: { name: "fake", version: "1.0.0" },
    image: null,
    outputs: Object.fromEntries(outputs.map((file) => [`${stage}/${round}/${file}`, hashOf(`${round}/${file}`)])),
    metrics: {},
    provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "unknown" },
  });
  const lineOf = (rounds: Record<string, Step>[]) => {
    const manifest: Manifest = {
      version: 2,
      project: "props",
      id: "lantern",
      kind: "prop",
      rounds: Object.fromEntries(
        rounds.map((steps, index) => [
          `r${index + 1}`,
          {
            created_at: new Date(Date.UTC(2026, 10, 1, index)).toISOString(),
            version: index + 1,
            stages: Object.fromEntries(
              Object.entries(steps).map(([stage, step]) => [stage, recordOf(`r${index + 1}`, stage, step)]),
            ),
          },
        ]),
      ),
    };
    return versionLine(manifest, []);
  };
  const changedIn = (...rounds: Record<string, Step>[]) => lineOf(rounds).versions.at(-1)?.changed;

  test("a swapped style picture is told once, not again as an input", () => {
    const step = (name: string): Step => ({
      params: drawing({ references: [`references/${hashOf(name)}.png`] }),
      outputs: ["final.png"],
      inputs: { [`references/${hashOf(name)}.png`]: hashOf(name) },
    });
    assert.deepEqual(
      changedIn({ picture: step("a") }, { picture: step("b") })?.list.map((change) =>
        "text" in change ? change.text : change.what,
      ),
      ["style pictures: + 1, − 1"],
    );
  });

  test("a redraw that only renames its picture changes nothing, also for the step that takes it", () => {
    const round = (name: string, file: string) => ({
      picture: { params: drawing({ output: file }), outputs: [file] },
      shape: {
        params: { steps: 4 },
        outputs: ["model.glb"],
        inputs: { [`picture/${file}`]: hashOf(`${name}/${file}`) },
      },
    });
    assert.deepEqual(changedIn(round("r1", "final.png"), round("r2", "again.png")), {
      since: 1,
      recorded: true,
      list: [],
      more: 0,
    });
  });

  test("a renamed picture is no change when another stage recorded the same draw", () => {
    const drawn = (file: string): Step => ({ params: drawing({ output: file }), outputs: [file] });
    const round = (name: string, file: string) => ({
      picture: drawn(file),
      hero: drawn("hero.png"),
      shape: shapeFrom(name, file),
    });
    assert.deepEqual(changedIn(round("r1", "a.png"), round("r2", "b.png"))?.list, []);
  });

  const shapeFrom = (round: string, file: string): Step => ({
    params: { steps: 4 },
    outputs: ["model.glb"],
    inputs: { [`picture/${file}`]: hashOf(`${round}/${file}`) },
  });
  const whatOf = (changes: ReturnType<typeof changedIn>) => changes?.list.map(({ what }) => what);

  test("another picture taken as the input is said, when nothing proves that it was only renamed", () => {
    const seeded = (round: string, file: string) => ({
      picture: { params: { steps: 4 }, outputs: [file] },
      shape: shapeFrom(round, file),
    });
    assert.deepEqual(whatOf(changedIn(seeded("r1", "seed-1.png"), seeded("r2", "seed-2.png"))), ["input"]);
    const front = { prompt: "the front of a lantern" };
    const both = drawing({ ...front, output: "front.png" }, { output: "back.png", prompt: "the back of a lantern" });
    const changes = changedIn(
      { picture: { params: both, outputs: ["front.png", "back.png"] }, shape: shapeFrom("r1", "back.png") },
      { picture: { params: drawing(front), outputs: ["final.png"] }, shape: shapeFrom("r2", "final.png") },
    );
    assert.deepEqual(whatOf(changes), ["entries", "input"]);
  });

  const prompts = {
    English: (n: number) => `a lantern ${words(300)} with handle ${n}`,
    Chinese: (n: number) => `${"黄铜灯笼".repeat(60)}${n} ${words(40)} ${n}${"细把手".repeat(60)}`,
    "Chinese without spaces": (n: number) => `${"黄铜灯笼".repeat(60)}${n}${"细把手".repeat(60)}`,
    "one letter in many places": (n: number) =>
      Array.from({ length: 50 }, (_, index) => `${String.fromCharCode(97 + (n % 26))} same${index} word`).join(" "),
  };
  for (const [name, promptOf] of Object.entries(prompts))
    test(`40 versions with twelve edited draws stay small, and count the changes left out: ${name}`, () => {
      const files = Array.from({ length: 12 }, (_, index) => `view-${index}.png`);
      const round = (n: number) => ({
        picture: { params: drawing(...files.map((output) => ({ output, prompt: promptOf(n) }))), outputs: files },
      });
      const { versions } = lineOf(Array.from({ length: 40 }, (_, index) => round(index)));
      assert.ok(versions.slice(1).every(({ changed }) => changed && changed.list.length + changed.more === 12));
      const size = Buffer.byteLength(JSON.stringify(versions.map(({ changed }) => changed)));
      assert.ok(size <= 28 * 1024, `the changes are ${size} bytes`);
    });

  test("420 draws edited at both ends are read within a second", () => {
    const files = Array.from({ length: 420 }, (_, index) => `try-${index}.png`);
    const round = (word: string) => ({
      picture: {
        params: drawing(...files.map((output) => ({ output, prompt: `${word} ${words(450)} ${word}` }))),
        outputs: files,
      },
    });
    const started = process.cpuUsage();
    const changed = changedIn(round("old"), round("new"));
    const took = processorMs(started);
    assert.equal((changed?.list.length ?? 0) + (changed?.more ?? 0), 420);
    assert.ok(took < 1000, `the line took ${Math.round(took)} ms`);
    const startedAll = process.cpuUsage();
    const texts = said(round("old").picture.params, round("new").picture.params);
    const tookAll = processorMs(startedAll);
    assert.ok(texts.every((text) => /^prompt of \S+ \+ “new”, “new” − “old”, “old”$/.test(text)));
    assert.ok(tookAll < 1000, `every difference took ${Math.round(tookAll)} ms`);
  });

  test("420 rewritten draws, inputs and outputs are read within a second", () => {
    const files = Array.from({ length: 420 }, (_, index) => `try-${index}.png`);
    const step = (word: string): Step => ({
      params: drawing(
        ...files.map((output) => ({
          output,
          prompt: `a lantern ${words(300, word)}`,
          references: [`sheets/${output}`],
        })),
      ),
      outputs: files,
      inputs: Object.fromEntries(files.map((file) => [`sheets/${file}`, hashOf(`${word}/${file}`)])),
    });
    const started = process.cpuUsage();
    const changed = changedIn({ series: step("old") }, { series: step("new") });
    const took = processorMs(started);
    assert.equal((changed?.list.length ?? 0) + (changed?.more ?? 0), 840);
    assert.ok(took < 1000, `the line took ${Math.round(took)} ms`);
  });
});
