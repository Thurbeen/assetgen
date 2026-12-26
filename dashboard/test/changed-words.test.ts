import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { sha256Of } from "../../core/src/references/library.ts";
import type { Difference } from "../../core/src/setting-differences.ts";
import { answer, emptyProject, lines, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

type Compared = { steps: { same_settings: boolean; changed: { settings: Difference[] } }[] };
type Line = { versions: { changed: { list: Difference[] } | null }[] };
type Drawn = { prompt: string; seed: number; references: string[]; output?: string };

const hash = (text: string) => sha256Of(Buffer.from(text));
const styled = (name: string) => `references/${hash(name)}.png`;
const FILLER = Array.from({ length: 300 }, (_, index) => `detail${index}`).join(" ");
const PROMPT = `A brass lantern with a thick iron handle and clear glass, ${FILLER}`;

const roundOf = (n: number, { prompt, seed, references, output = "final.png" }: Drawn) => ({
  created_at: `2026-11-0${n}T10:00:00.000Z`,
  version: n,
  stages: {
    picture: {
      state: "checked",
      job_key: hash(`job ${n}`),
      inputs: Object.fromEntries(references.map((name) => [name, name.slice("references/".length, -".png".length)])),
      params: { model: "klein-4b", seed, steps: 4, width: 1024, height: 1024, draws: [{ output, prompt, references }] },
      tool: { name: "fake", version: "1.0.0" },
      image: null,
      outputs: { [`picture/r${n}/${output}`]: hash(`picture ${n}`) },
      metrics: {},
      provenance: { model_revision: null, tool_versions: {}, seed, assetgen_commit: "unknown" },
    },
  },
});

const DRAWN: Drawn[] = [
  { prompt: PROMPT, seed: 41, references: [styled("one"), styled("two")] },
  { prompt: PROMPT.replace("thick iron", "thin"), seed: 41, references: [styled("one"), styled("two")] },
  { prompt: PROMPT.replace("thick iron", "thin"), seed: 57, references: [styled("one"), styled("three")] },
  {
    prompt: `An anvil ${FILLER.replaceAll("detail", "other")}`,
    seed: 57,
    references: [styled("one"), styled("three")],
  },
  {
    prompt: `An anvil ${FILLER.replaceAll("detail", "other")}`,
    seed: 57,
    references: [styled("one"), styled("three")],
    output: "again.png",
  },
];
const PAIRS = [
  ["1", "2"],
  ["2", "3"],
  ["3", "4"],
  ["4", "5"],
] as const;

const textsIn = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(textsIn)
      : [];

function assertNothingRaw(said: string, value?: unknown) {
  assert.doesNotMatch(said, /\\?"output\\?":/);
  for (const text of value === undefined ? [said] : textsIn(value)) assert.ok(!text.includes("[{"), text);
}

describe("what changed in the settings of a picture step", () => {
  let at: Side;
  let server: Awaited<ReturnType<typeof startDashboard>>;
  before(async () => {
    at = emptyProject();
    const rounds = Object.fromEntries(DRAWN.map((drawn, index) => [`r${index + 1}`, roundOf(index + 1, drawn)]));
    const manifest = { version: 2, project: "Demo", id: "lantern", kind: "prop", rounds };
    mkdirSync(join(at.world.store, "lantern"), { recursive: true });
    writeFileSync(join(at.world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
    server = await startDashboard(["--config", at.config], { env: at.world.env });
  });
  after(() => server.server.kill());

  const FIRST_WORDS = /^new prompt “An anvil other0 .*” and \d+ more words$/;

  test("asset compare says each difference in words a person can read", () => {
    const said = PAIRS.map((pair) => lines(at, "asset", "compare", "lantern", ...pair).split("\n"));
    assert.ok(said[0]?.includes("  prompt + “thin” − “thick iron”"), said[0]?.join("\n"));
    assert.ok(said[1]?.includes("  seed 41 → 57"));
    assert.ok(said[1]?.includes("  style pictures: + 1, − 1"));
    assert.ok(said[2]?.some((line) => FIRST_WORDS.test(line.trim())));
    assert.ok(said[3]?.includes("  same settings"));
  });

  test("asset versions says the same on its line", () => {
    const changed = lines(at, "asset", "versions", "lantern")
      .split("\n")
      .filter((line) => line.includes("changed: "))
      .map((line) => line.replace(/^.*changed: /, ""));
    assert.equal(changed[0], "prompt + “thin” − “thick iron”");
    assert.equal(changed[1], "style pictures: + 1, − 1; seed 41 → 57");
    assert.match(changed[2] ?? "", FIRST_WORDS);
    assert.equal(changed[3], "nothing recorded differs from Version 4");
  });

  test("the command, the route and the comparison carry one structure, and never the raw settings", async () => {
    const read = async (path: string) => (await fetch(`${server.base}/p/demo/api/${path}`)).json();
    const line = (await read("asset-versions?asset=lantern")) as Line;
    const told = answer<Line>(at, "asset", "versions", "lantern");
    const differences = ({ versions }: Line) => versions.map(({ changed }) => changed?.list ?? null);
    assert.deepEqual(differences(line), differences(told));
    assert.deepEqual(line.versions[1]?.changed?.list, [
      {
        step: "picture",
        label: "Picture",
        what: "words",
        field: "prompt",
        added: ["thin"],
        removed: ["thick iron"],
        text: "prompt + “thin” − “thick iron”",
      },
    ]);
    const answers: unknown[] = [line, told];
    for (const [index, [a, b]] of PAIRS.entries()) {
      const compared = (await read(`asset-compare?asset=lantern&a=${a}&b=${b}`)) as Compared;
      const ofLine = line.versions[index + 1]?.changed?.list ?? [];
      assert.deepEqual(
        compared.steps[0]?.changed.settings.map(({ text }) => text),
        ofLine.map(({ text }) => text),
      );
      answers.push(compared, answer(at, "asset", "compare", "lantern", a, b));
      assertNothingRaw(lines(at, "asset", "compare", "lantern", a, b));
    }
    assertNothingRaw(lines(at, "asset", "versions", "lantern"));
    for (const each of answers) assertNothingRaw(JSON.stringify(each), each);
  });
});

test("a comparison with a record that holds no settings says so, and calls nothing the same", () => {
  const at = emptyProject();
  const [first, second] = [roundOf(1, DRAWN[0] as Drawn), roundOf(2, DRAWN[0] as Drawn)];
  Object.assign(first.stages.picture, { params: {} });
  const manifest = { version: 2, project: "Demo", id: "anvil", kind: "prop", rounds: { r1: first, r2: second } };
  mkdirSync(join(at.world.store, "anvil"), { recursive: true });
  writeFileSync(join(at.world.store, "anvil", "manifest.json"), JSON.stringify(manifest));
  const said = lines(at, "asset", "compare", "anvil");
  assert.match(said, /^ {2}settings not recorded$/m);
  assert.doesNotMatch(said, /same settings|not set|draws/);
});
