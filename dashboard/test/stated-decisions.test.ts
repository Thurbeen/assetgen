import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir, type World } from "../../core/test/runner/support.ts";
import { PERSONAL_WRITES, type Scope } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";
import { Refused } from "../src/review.ts";
import { readStated } from "../src/stated.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");
const SESSION = ["--session", "evening chat"];
const THROUGH = "owner, through session evening chat";

type Side = { world: World; config: string };
type Idea = { id: string; title: string; state: string; pinned: boolean };

function run(at: Side, ...args: string[]) {
  const { FLEET_TASK: _, ...env } = at.world.env;
  const done = spawnSync(process.execPath, [CLI, ...args, "--config", at.config, "--json"], {
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

function thurcast<Answer>(at: Side, ...args: string[]): Answer {
  const done = run(at, ...args);
  assert.equal(done.code, 0, `${args.join(" ")}\n${done.stdout}\n${done.stderr}`);
  return JSON.parse(done.stdout);
}

function project(): Side {
  const world = makeWorld({ initialised: false });
  const at = { world, config: join(tempDir("stated-config"), "dashboard.json") };
  thurcast(at, "project", "create", "demo", "--name", "Demo", "--profile", "generic", "--store", world.store);
  return at;
}

const ideasOf = (at: Side) => thurcast<{ entries: Idea[] }>(at, "idea", "list").entries;
const addIdea = (at: Side, title: string) =>
  thurcast<Idea>(at, "idea", "add", "--title", title, "--note", `${title}, as the person described it`);

test("an agent marks ideas ready and pins one when the person said so, and the plain edit still refuses", async () => {
  const at = project();
  const picture = join(tempDir("stated-picture"), "lantern.png");
  writeFileSync(picture, await flatPng("#a0522d"));
  const lantern = thurcast<Idea>(at, "idea", "add", picture, "--title", "Clay lantern");
  const crate = addIdea(at, "Rope crate");
  assert.deepEqual(
    ideasOf(at).map(({ state }) => state),
    ["draft", "draft"],
  );

  thurcast(at, "idea", "ready", lantern.id, crate.id, ...SESSION);
  thurcast(at, "idea", "pin", lantern.id, ...SESSION);
  assert.deepEqual(
    ideasOf(at).map(({ title, state, pinned }) => [title, state, pinned]),
    [
      ["Clay lantern", "ready", true],
      ["Rope crate", "ready", false],
    ],
  );
  thurcast(at, "idea", "unpin", lantern.id, ...SESSION);
  thurcast(at, "idea", "unready", crate.id, ...SESSION);
  assert.deepEqual(
    ideasOf(at).map(({ state, pinned }) => [state, pinned]),
    [
      ["ready", false],
      ["draft", false],
    ],
  );

  assert.deepEqual(
    readStated(at.world.store).map(({ by, decision, named }) => [by, decision, named]),
    [
      [THROUGH, "idea ready", [lantern.id, crate.id]],
      [THROUGH, "idea pin", [lantern.id]],
      [THROUGH, "idea unpin", [lantern.id]],
      [THROUGH, "idea unready", [crate.id]],
    ],
  );

  const bare = thurcast<Idea>(at, "idea", "add", "--title", "No words yet");
  const partly = run(at, "idea", "ready", crate.id, bare.id, lantern.id);
  assert.equal(partly.code, 1, partly.stdout);
  assert.match(partly.stderr, new RegExp(`${bare.id}: .*done before it: ${crate.id}; not tried: ${lantern.id}`));
  assert.deepEqual(readStated(at.world.store).at(-1)?.named, [crate.id]);

  const edit = run(at, "idea", "edit", lantern.id, "--title", "Brass lantern");
  assert.equal(edit.code, 1, edit.stdout);
  assert.match(edit.stderr, /only a person changes an entry that is ready/);
});

test("a caller outside the page still cannot mark an idea ready or confirm a direction through the routes", async () => {
  const at = project();
  const { id } = addIdea(at, "Clay lantern");
  const dashboard = loadDashboard(at.config, undefined);
  const outside = { dashboard, config: dashboard.projects[0], env: at.world.env, agentTask: "an agent" } as Scope;
  const isPersonOnly = (error: unknown) => error instanceof Refused && error.status === 403;
  await assert.rejects(
    async () => PERSONAL_WRITES["POST /api/references/edit"](outside, { id, state: "ready" }),
    isPersonOnly,
  );
  assert.throws(
    () => PERSONAL_WRITES["POST /api/direction/decide"](outside, { version: 1, decision: "confirmed" }),
    isPersonOnly,
  );
  await assert.rejects(
    async () => PERSONAL_WRITES["POST /api/proposals/create"](outside, { rows: [{ id: "p1" }] }),
    isPersonOnly,
  );
});

test("an agent confirms the direction the person agreed to, recorded as the owner's through its session", () => {
  const at = project();
  const draft = join(tempDir("stated-direction"), "direction.json");
  writeFileSync(draft, JSON.stringify(thurcast(at, "direction", "draft")));
  const { version } = thurcast<{ version: number }>(at, "direction", "propose", draft);

  const waiting = thurcast<{ waiting: { what: string; next: string }[] }>(at, "status").waiting;
  assert.deepEqual(waiting, [
    { for: "you", what: `confirm direction ${version}`, next: `thurcast direction confirm ${version}` },
  ]);
  const confirmed = thurcast<{ state: string; decided_by: string }>(
    at,
    "direction",
    "confirm",
    String(version),
    ...SESSION,
  );
  assert.deepEqual([confirmed.state, confirmed.decided_by], ["confirmed", THROUGH]);
  const shown = thurcast<{ in_force: { version: number } | null; waiting: unknown }>(at, "direction", "show");
  assert.deepEqual([shown.in_force?.version, shown.waiting], [version, null]);

  writeFileSync(draft, JSON.stringify(thurcast(at, "direction", "draft")));
  const second = thurcast<{ version: number }>(at, "direction", "propose", draft);
  const dismissed = thurcast<{ state: string; decided_by: string }>(at, "direction", "dismiss", String(second.version));
  assert.deepEqual(
    [dismissed.state, dismissed.decided_by],
    ["dismissed", "owner, through an agent on the command line"],
  );
});

test("an agent creates the assets of the list the person chose, and only those", () => {
  const at = project();
  const lantern = addIdea(at, "Clay lantern");
  const crate = addIdea(at, "Rope crate");
  thurcast(at, "idea", "ready", lantern.id, crate.id);
  const { added } = thurcast<{ added: { id: string; name: string }[] }>(at, "asset", "propose");
  assert.equal(added.length, 2);
  const [first, second] = added as [{ id: string; name: string }, { id: string; name: string }];

  const answer = thurcast<{ created: { id: string; batch: string }[]; refused: unknown[] }>(
    at,
    "asset",
    "create-listed",
    first.id,
    ...SESSION,
  );
  assert.deepEqual([answer.created.map(({ id }) => id), answer.refused], [[first.id], []]);
  const states = thurcast<{ proposals: { id: string; state: string }[] }>(at, "asset", "proposals").proposals;
  assert.equal(states.find(({ id }) => id === second.id)?.state, "proposed");
  assert.notEqual(states.find(({ id }) => id === first.id)?.state, "proposed");
  const queued = thurcast<{ batches: { name: string }[] }>(at, "batch", "list").batches.map(({ name }) => name);
  assert.deepEqual(
    queued,
    answer.created.map(({ batch }) => batch),
  );

  assert.deepEqual(
    readStated(at.world.store)
      .map(({ by, decision, named }) => [by, decision, named])
      .at(-1),
    [THROUGH, "asset create-listed", [first.id]],
  );
  const again = run(at, "asset", "create-listed", first.id);
  assert.equal(again.code, 1, again.stdout);
  assert.match(again.stderr, new RegExp(`${first.name} already exists as an asset: nothing was created`));
  const notANumber = run(at, "direction", "confirm", "0x1");
  assert.equal(notANumber.code, 2, notANumber.stdout);

  const unknown = run(at, "asset", "create-listed", "nothing-like-it");
  assert.equal(unknown.code, 1, unknown.stdout);
  assert.match(unknown.stderr, /no proposed asset nothing-like-it.*thurcast asset proposals/);
});
