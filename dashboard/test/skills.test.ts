import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { CAPABILITIES } from "../../core/src/capabilities.ts";
import { NAME } from "../../core/src/compat.ts";
import { removedNoun } from "../../core/src/removed-commands.ts";

const SKILLS = join(import.meta.dirname, "..", "..", ".agents", "skills");

const MOVES_IN = `only in the second command line until it moves into ${NAME}`;
const LIVE_VIEW = "a live view of the page; status says once what runs and whether the GPU is busy";

const WITHOUT_A_COMMAND: Record<string, string> = {
  "pipeline.gpu": LIVE_VIEW,
  "pipeline.events": LIVE_VIEW,
  "pipeline.adapters": MOVES_IN,
  "pipeline.dense": MOVES_IN,
  "review.gate-2": "review approve ASSET ROUND STAGE --seed N does it",
  "review.winner": "review approve ASSET ROUND STAGE --try N does it",
  "review.images": "a person reviews images on the page until the decision commands exist",
  "review.findings": "QA findings are read and closed on the page",
  "review.palette": "the palette is edited on the page",
  "assets.files": "sheet, run list and gate list give the pictures and their absolute paths",
  "assets.provenance": "run list gives the inputs and outputs of each step",
  "assets.check": MOVES_IN,
  "rental.key": "rental account key reads a key that only a person types",
  "rental.secret": MOVES_IN,
  "storage.init": "project create marks the store",
  "projects.rules": MOVES_IN,
};

const skillFiles = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? skillFiles(join(folder, entry.name))
      : entry.name.endsWith(".md")
        ? [join(folder, entry.name)]
        : [],
  );

const FILES = skillFiles(SKILLS);
const TEXT = FILES.map((file) => readFileSync(file, "utf8")).join("\n");

const LOWER_CASE_WORD = /^[a-z][a-z-]*$/;

const leadOf = (command: string) => {
  const words = command.split(" ");
  const end = words.findIndex((word) => !LOWER_CASE_WORD.test(word));
  return words.slice(0, end === -1 ? words.length : end).join(" ");
};

const names = (command: string) => new RegExp(`${NAME} ${leadOf(command)}(?![a-z-])`).test(TEXT);

describe("the skills cover what the tool can do", () => {
  test("every capability has a command, or is listed with the reason it has none", () => {
    const missing = CAPABILITIES.filter(({ id, commands }) => commands.length === 0 && !WITHOUT_A_COMMAND[id]);
    assert.deepEqual(
      missing.map(({ id }) => id),
      [],
      "give each a command in core/src/capabilities.ts, or list it in WITHOUT_A_COMMAND with a reason",
    );
  });

  test("a capability listed without a command still has none", () => {
    const stale = Object.keys(WITHOUT_A_COMMAND).filter(
      (id) => CAPABILITIES.find((capability) => capability.id === id)?.commands.length !== 0,
    );
    assert.deepEqual(stale, [], "remove these from WITHOUT_A_COMMAND: they have a command now, or are gone");
  });

  test("a skill names the command of every capability", () => {
    const unnamed = CAPABILITIES.flatMap(({ id, commands }) =>
      commands.filter((command) => !names(command)).map((command) => `${id}: ${command}`),
    );
    assert.deepEqual(unnamed, [], `write "${NAME} <command>" in a file under .agents/skills for each`);
  });

  test("no skill names a removed command", () => {
    assert.doesNotMatch(TEXT, /\bpipeline (show|save|check)\b/);
    const removed = [...TEXT.matchAll(new RegExp(`${NAME} ([a-z][a-z-]*)`, "g"))].filter(([, noun]) =>
      removedNoun(noun),
    );
    assert.deepEqual(
      removed.map(([command]) => command),
      [],
    );
  });

  test("every skill has a name and a description, and its links lead to files", () => {
    for (const file of FILES.filter((each) => each.endsWith("SKILL.md"))) {
      const text = readFileSync(file, "utf8");
      assert.match(text, /^---\nname: [a-z-]+\ndescription: .{40,1024}\n---\n/, file);
    }
    for (const file of FILES)
      for (const [, target] of readFileSync(file, "utf8").matchAll(/\]\((?!https?:)([^)#]+)(?:#[^)]*)?\)/g))
        assert.ok(existsSync(join(dirname(file), target as string)), `${file} links to ${target}, which is not there`);
  });

  test("the skills type the command by its name, so they work outside the checkout", () => {
    assert.doesNotMatch(TEXT, /uv run thurcast(?!` inside that checkout)/, "write thurcast, not uv run thurcast");
  });
});
