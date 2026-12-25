import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { batch, stage } from "../../core/test/runner/support.ts";
import type { Status } from "../src/status.ts";
import { answer, emptyProject, fileOf, lines, type Side } from "./command-support.ts";

const headingsOf = (text: string) => text.split("\n").map((line) => line.split("  ")[0]);
const queued = (at: Side, name: string, assets: string[]) =>
  answer(at, "batch", "add", fileOf("batch.json", batch(at.world, name, assets, [stage("concept")])));
const ideasLine = (at: Side) =>
  lines(at, "status")
    .split("\n")
    .find((line) => line.startsWith("ideas "));

test("status counts the ideas, the wanted assets and the assets that come from no idea", () => {
  const at = emptyProject();
  queued(at, "harbour", ["lantern", "rope-coil", "anchor"]);
  assert.equal(ideasLine(at), undefined, "a project with no idea has no such line");
  assert.deepEqual(answer<Status>(at, "status").ideas, { total: 0, drafts: 0, wanted: 0, assets_from_no_idea: 3 });

  const addIdea = (title: string) =>
    answer<{ id: string }>(at, "idea", "add", "--title", title, "--note", title, "--session", "evening chat").id;
  const glass = addIdea("Glass");
  answer(at, "idea", "ready", addIdea("Rope"), "--session", "evening chat");
  answer(at, "asset", "link", "lantern", "--use", glass);
  const wanted = ["buoy", "bell"].map((name) => ({ name, kind: "prop", prompt: name, entries: [glass] }));
  answer(at, "asset", "propose", fileOf("rows.json", wanted));

  assert.deepEqual(answer<Status>(at, "status").ideas, { total: 2, drafts: 1, wanted: 2, assets_from_no_idea: 2 });
  assert.match(
    ideasLine(at) ?? "",
    /^ideas +2 ideas, 1 draft; 2 wanted assets not created; 2 assets come from no idea$/,
  );
  assert.deepEqual(headingsOf(lines(at, "status")).filter(Boolean).slice(-3), ["assets", "ideas", "spend"]);

  queued(at, "pier", ["buoy"]);
  assert.deepEqual(answer<Status>(at, "status").ideas, { total: 2, drafts: 1, wanted: 1, assets_from_no_idea: 2 });
});

test("status still answers when the ideas cannot be read, and says so", () => {
  const at = emptyProject();
  writeFileSync(join(at.world.store, "_pipeline", "references.json"), "{");
  const found = answer<Status>(at, "status");
  assert.equal(found.ideas, null);
  assert.match(found.problems.join("\n"), /the ideas cannot be read/);
});
