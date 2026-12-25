import assert from "node:assert/strict";
import { test } from "node:test";
import { fullIdeaId, shortIdeaIds } from "../../src/references/idea-ids.ts";
import { Refusal } from "../../src/runner/queue.ts";

const LAMP = { id: "1f0c2a9b7d3e", title: "Street lamp" };
const ROPE = { id: "1f0c2b00aa11", title: "Rope" };
const GOLEM = { id: "5b1e9c40d2f7", title: "Golem" };
const IDEAS = [LAMP, ROPE, GOLEM];

test("a short name is the shortest prefix of at least four characters that names one idea", () => {
  assert.deepEqual(Object.fromEntries(shortIdeaIds(IDEAS)), {
    [LAMP.id]: "1f0c2a",
    [ROPE.id]: "1f0c2b",
    [GOLEM.id]: "5b1e",
  });
});

test("a prefix of one idea gives its ID, and a full ID or an unknown name stays as it was given", () => {
  for (const given of ["1f0c2a", "1f0c2a9b", LAMP.id]) assert.equal(fullIdeaId(IDEAS, given), LAMP.id);
  for (const given of ["5b1", "ffff", ""]) assert.equal(fullIdeaId(IDEAS, given), given);
});

test("a prefix of several ideas is refused with the ideas it matches", () => {
  assert.throws(
    () => fullIdeaId(IDEAS, "1f0c"),
    (error) =>
      error instanceof Refusal &&
      /1f0c2a {2}Street lamp/.test(error.message) &&
      /1f0c2b {2}Rope/.test(error.message) &&
      !error.message.includes("Golem"),
  );
});
