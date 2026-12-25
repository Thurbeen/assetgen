import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { readProposals } from "../../core/src/references/proposals-file.ts";
import { ROUTES, type Scope } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";
import { answer, emptyProject, fileOf, lines, refusal, type Side, snapshot, thurcast } from "./command-support.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { readStated } from "../src/stated.ts";
import { drawnByHand } from "./ideas-store.ts";

const SESSION = ["--session", "evening chat"];
const AGENT = "evening chat";

type Idea = { id: string; used_by: { assets: string[]; links: { asset: string; by: string }[] } };
type Row = { id: string; name: string; state: string; entries: string[]; ends_as?: string; family?: string };

const addIdea = (at: Side, title: string) => answer<Idea>(at, "idea", "add", "--title", title, "--note", title).id;

function harbour() {
  const at = emptyProject();
  for (const asset of ["lantern", "rope-coil"]) drawnByHand(at, asset);
  return { at, glass: addIdea(at, "Glass"), rope: addIdea(at, "Rope") };
}

const scopeOf = (at: Side) => {
  const dashboard = loadDashboard(at.config, undefined);
  return { dashboard, config: dashboard.projects[0], env: at.world.env } as Scope;
};
const originOf = async (at: Side, id: string) => (await ROUTES["GET /api/asset/origin"](scopeOf(at), { id })).origin;
const usedBy = (at: Side, id: string) =>
  answer<{ entries: Idea[] }>(at, "idea", "list").entries.find((idea) => idea.id === id)?.used_by;
const queueOf = (at: Side) => {
  const folder = join(at.world.store, "_pipeline", "queue");
  return existsSync(folder) ? snapshot(folder) : {};
};
const linksIn = (at: Side) => readProposals(at.world.store).map(({ state, asset, entries }) => [state, asset, entries]);

describe("links from existing assets to ideas", () => {
  test("a link to draft ideas queues nothing, shows on the idea and the asset, and is replaced by the next", async () => {
    const { at, glass, rope } = harbour();
    const queue = queueOf(at);
    answer(at, "asset", "link", "lantern", "--use", glass, "--use", rope, ...SESSION);
    assert.deepEqual(linksIn(at), [["created", "lantern", [glass, rope]]]);
    const [{ proposed_by: by } = {}] = readProposals(at.world.store);
    assert.match(by ?? "", new RegExp(AGENT));
    assert.deepEqual(usedBy(at, rope), { directions: [], assets: ["lantern"], links: [{ asset: "lantern", by }] });
    assert.deepEqual(await originOf(at, "lantern"), {
      drawn: false,
      direction: null,
      subject: null,
      pose: null,
      entries: [
        { id: glass, title: "Glass", linked_by: by },
        { id: rope, title: "Rope", linked_by: by },
      ],
    });

    answer(at, "asset", "link", "lantern", "--use", rope);
    assert.deepEqual(linksIn(at), [["created", "lantern", [rope]]]);
    assert.deepEqual(usedBy(at, glass)?.assets, []);
    assert.deepEqual(queueOf(at), queue);
    assert.deepEqual(answer<{ proposals: Row[] }>(at, "asset", "proposals").proposals, [], "a link is no wanted asset");
    assert.match(lines(at, "asset", "link", "--help"), /draft/);
  });

  test("a file links many assets, and one refused row leaves the store as it was", () => {
    const { at, glass, rope } = harbour();
    const before = snapshot(at.world.store);
    const good = { asset: "lantern", entries: [glass] };
    for (const [row, named] of [
      [{ asset: "no-such-crate", entries: [glass] }, /no-such-crate/],
      [{ asset: "rope-coil", entries: ["no-such-idea"] }, /no-such-idea/],
      [{ asset: "rope-coil", entries: [] }, /entries/],
      [good, /lantern/],
    ] as const) {
      assert.match(refusal(at, "asset", "link", fileOf("links.json", [good, row])).error, named);
      assert.deepEqual(snapshot(at.world.store), before);
    }
    assert.match(refusal(at, "asset", "link", "lantern").error, /--use/);

    const file = fileOf("links.json", [good, { asset: "rope-coil", entries: [glass, rope] }]);
    assert.match(lines(at, "asset", "link", file), /rope-coil/);
    assert.deepEqual(usedBy(at, glass)?.assets, ["lantern", "rope-coil"]);
  });

  test("unlink takes away the named ideas, or all of them, and refuses one that is not linked", async () => {
    const { at, glass, rope } = harbour();
    answer(at, "asset", "link", "lantern", glass, rope);
    answer(at, "asset", "unlink", "lantern", "--use", glass);
    assert.deepEqual(linksIn(at), [["created", "lantern", [rope]]]);
    assert.match(refusal(at, "asset", "unlink", "lantern", glass).error, new RegExp(glass));
    answer(at, "asset", "unlink", "lantern");
    assert.deepEqual(linksIn(at), []);
    assert.equal(await originOf(at, "lantern"), null);
    assert.match(refusal(at, "asset", "unlink", "lantern").error, /lantern/);
  });
});

describe("a wanted asset that gets made by another path", () => {
  const madeBy: [string, (at: Side, name: string) => void][] = [
    ["a picture put in the store", drawnByHand],
    [
      "batch add",
      (at, name) => {
        const queued = batch(at.world, "harbour", [{ id: name, kind: "prop", params: {} }], [stage("concept")]);
        answer(at, "batch", "add", fileOf("batch.json", queued));
      },
    ],
    [
      "final queue --list",
      (at, name) => {
        const list = fileOf("list.json", { images: [{ id: name, kind: "prop", prompt: "A buoy" }] });
        answer(at, "final", "queue", "--list", list, "--max-cost", "1", "--revision", "a".repeat(40), "--hold");
      },
    ],
    ["asset create", (at, name) => void answer(at, "asset", "create", name, "--kind", "prop", "--prompt", "A buoy")],
  ];

  const wantedFrom = (at: Side, entries: string[], ...names: string[]) => {
    const rows = names.map((name) => ({ name, kind: "prop", prompt: `A ${name}`, entries }));
    return answer<{ added: Row[] }>(at, "asset", "propose", fileOf("rows.json", rows), ...SESSION).added[0]?.id ?? "";
  };

  for (const [path, make] of madeBy)
    test(`${path}: it comes from the ideas of its row and is not wanted any more`, async () => {
      const { at, glass, rope } = harbour();
      wantedFrom(at, [glass, rope], "buoy", "bell");
      make(at, "buoy");

      const { proposals } = await ROUTES["GET /api/proposals"](scopeOf(at));
      assert.deepEqual(
        proposals.map(({ name, state, asset }) => [name, state, asset]),
        [
          ["buoy", "created", "buoy"],
          ["bell", "proposed", undefined],
        ],
      );
      const { entries } = await ROUTES["GET /api/references"](scopeOf(at));
      const by = proposals[0]?.proposed_by ?? "";
      assert.match(by, new RegExp(AGENT));
      for (const { used_by: used } of entries)
        assert.deepEqual([used.assets, used.links], [["buoy"], [{ asset: "buoy", by }]]);
      assert.deepEqual(
        (await originOf(at, "buoy"))?.entries.map(({ id, linked_by }) => [id, linked_by]),
        [
          [glass, by],
          [rope, by],
        ],
      );
    });

  test("it is not created again, no longer changes, and gives up an idea when it is unlinked", () => {
    const { at, glass, rope } = harbour();
    const id = wantedFrom(at, [glass, rope], "buoy");
    drawnByHand(at, "buoy");
    const queue = queueOf(at);
    assert.match(refusal(at, "asset", "create-listed", id, ...SESSION).error, /buoy already exists/);
    assert.deepEqual(answer(at, "asset", "create-listed", "--all", ...SESSION), { created: [], refused: [] });
    assert.match(refusal(at, "asset", "edit-proposal", id, "--name", "float").error, /buoy already exists/);
    assert.deepEqual(queueOf(at), queue);

    answer(at, "asset", "unlink", "buoy", glass);
    assert.deepEqual(usedBy(at, glass)?.assets, []);
    assert.deepEqual(usedBy(at, rope)?.assets, ["buoy"]);
  });

  test("a wanted asset is not renamed to an asset that exists, which would take its place", () => {
    const { at, glass } = harbour();
    const id = wantedFrom(at, [glass], "buoy");
    assert.match(refusal(at, "asset", "edit-proposal", id, "--name", "lantern").error, /lantern already an asset/);
    assert.deepEqual(usedBy(at, glass)?.assets, []);
  });
});

describe("the list of wanted assets", () => {
  test("a name that is already wanted, already an asset or twice in the file is refused, and nothing is written", () => {
    const { at, glass } = harbour();
    const row = (name: string) => ({ name, kind: "prop", prompt: `A ${name}`, entries: [glass] });
    const file = fileOf("rows.json", [row("buoy"), row("bell")]);
    const { added } = answer<{ added: Row[] }>(at, "asset", "propose", file);
    const before = snapshot(at.world.store);
    const refused = (...names: string[]) => refusal(at, "asset", "propose", fileOf("again.json", names.map(row))).error;
    assert.match(refusal(at, "asset", "propose", file).error, /buoy, bell already wanted: nothing was proposed/);
    assert.match(refused("crate", "lantern", "buoy"), /buoy already wanted; lantern already an asset/);
    assert.match(refused("crate", "crate"), /crate named twice/);
    assert.match(
      refusal(at, "asset", "edit-proposal", added[0]?.id ?? "", "--name", "bell").error,
      /bell already want/,
    );
    assert.deepEqual(snapshot(at.world.store), before);
  });

  test("a dismissed row is not taken back when its name is wanted again", async () => {
    const { at } = harbour();
    const propose = () =>
      ROUTES["POST /api/proposals"](scopeOf(at), {
        rows: [{ name: "buoy", kind: "prop", prompt: "A buoy", entries: [] }],
      });
    const id = (await propose()).added[0]?.id;
    const turn = (state: string) => ROUTES["POST /api/proposals/edit"](scopeOf(at), { id, state });
    await turn("dismissed");
    await turn("proposed");
    await turn("dismissed");
    await propose();
    await assert.rejects(turn("proposed"), /buoy already wanted/);
  });

  test("a wanted asset may name draft ideas, and only creating it needs them ready", () => {
    const { at, glass, rope } = harbour();
    const queue = queueOf(at);
    const row = { name: "bell", kind: "prop", prompt: "A bell", entries: [glass] };
    const { added } = answer<{ added: Row[] }>(at, "asset", "propose", fileOf("rows.json", [row]));
    const id = added[0]?.id ?? "";
    const wanted = () =>
      answer<{ proposals: Row[] }>(at, "asset", "proposals").proposals.map(({ state, entries }) => [state, entries]);
    assert.deepEqual(wanted(), [["proposed", [glass]]]);

    answer(at, "asset", "edit-proposal", id, "--use", glass, "--use", rope);
    assert.deepEqual(wanted(), [["proposed", [glass, rope]]]);
    const unknown = [{ ...row, entries: ["no-such-idea"] }];
    assert.match(refusal(at, "asset", "propose", fileOf("unknown.json", unknown)).error, /no entry no-such-idea/);
    assert.match(refusal(at, "asset", "edit-proposal", id, "--use", "no-such-idea").error, /no entry no-such-idea/);

    const create = () => {
      const done = thurcast(at, "asset", "create-listed", id, ...SESSION, "--json");
      return { code: done.code, ...(JSON.parse(done.stdout) as { created: Row[]; refused: { error: string }[] }) };
    };
    const isADraft = (title: string, idea: string) => `${title} (${idea}) is a draft: mark it ready to use it`;
    assert.deepEqual(create(), {
      code: 1,
      created: [],
      refused: [{ id, error: `bell: ${isADraft("Glass", glass)}` }],
    });
    answer(at, "idea", "ready", glass, ...SESSION);
    assert.equal(create().refused[0]?.error, `bell: ${isADraft("Rope", rope)}`);
    const alone = refusal(at, "asset", "create", "crate", "--kind", "prop", "--prompt", "A crate", "--use", rope);
    assert.equal(alone.error, isADraft("Rope", rope));
    assert.deepEqual(wanted(), [["proposed", [glass, rope]]]);
    assert.deepEqual(queueOf(at), queue);

    answer(at, "idea", "ready", rope, ...SESSION);
    assert.deepEqual(
      create().created.map(({ name }) => name),
      ["bell"],
    );
    assert.match(lines(at, "asset", "propose", "--help"), /draft/);
  });

  test("wanted assets are dismissed by id or by family, stay in the file, and the record says who did it", () => {
    const { at, glass } = harbour();
    const row = (name: string, family?: string) => ({
      name,
      kind: "prop",
      prompt: `A ${name}`,
      entries: [glass],
      family,
    });
    const rows = [row("buoy", "Dock props"), row("bell", "Dock props"), row("crate"), row("oar"), row("keg")];
    const { added } = answer<{ added: Row[] }>(at, "asset", "propose", fileOf("rows.json", rows));
    const [buoy = "", bell = "", crate = "", oar = "", keg = ""] = added.map(({ id }) => id);
    drawnByHand(at, "keg");
    const before = snapshot(at.world.store);
    const refused = (...asked: string[]) => refusal(at, "asset", "dismiss", ...asked, ...SESSION);
    assert.match(refused(crate, "no-such-row").error, /no-such-row.*nothing was dismissed/);
    assert.match(refused(crate, keg).error, /keg already exists as an asset.*nothing was dismissed/);
    assert.match(refused("--family", "Deck props").error, /no wanted asset.*Deck props.*families: Dock props: nothing/);
    assert.deepEqual(
      [refused().code, refused(crate, "--family", "Dock props").code, refused("--family", " ").code],
      [2, 2, 2],
    );
    assert.deepEqual(snapshot(at.world.store), before);

    const dismissed = (...asked: string[]) =>
      answer<{ dismissed: Row[] }>(at, "asset", "dismiss", ...asked, ...SESSION).dismissed.map(({ name }) => name);
    assert.deepEqual(dismissed("--family", "Dock props"), ["buoy", "bell"]);
    assert.deepEqual(dismissed(crate), ["crate"]);
    const { proposals } = answer<{ proposals: Row[] }>(at, "asset", "proposals");
    assert.deepEqual(
      proposals.map(({ id, state }) => [id, state]),
      [
        [buoy, "dismissed"],
        [bell, "dismissed"],
        [crate, "dismissed"],
        [oar, "proposed"],
        [keg, "created"],
      ],
    );
    assert.match(lines(at, "asset", "proposals"), new RegExp(`${buoy} +dismissed +buoy`));
    const through = "owner, through session evening chat";
    assert.deepEqual(
      readStated(at.world.store).map(({ by, decision, named }) => [by, decision, named]),
      [
        [through, "asset dismiss", [buoy, bell]],
        [through, "asset dismiss", [crate]],
      ],
    );
    assert.match(refused(crate).error, /already dismissed: crate/);
  });

  test("creating every wanted asset at once needs --all, and the refusal counts them", () => {
    const { at } = harbour();
    const rows = ["bell", "crate"].map((name) => ({ name, kind: "prop", prompt: `A ${name}`, entries: [] }));
    answer(at, "asset", "propose", fileOf("rows.json", rows));
    const queue = queueOf(at);
    assert.match(refusal(at, "asset", "create-listed", ...SESSION).error, /2 .*--all/);
    assert.equal(refusal(at, "asset", "create-listed", "some-id", "--all").code, 2);
    assert.deepEqual(queueOf(at), queue);
    assert.equal(answer<{ created: Row[] }>(at, "asset", "create-listed", "--all", ...SESSION).created.length, 2);
  });

  test("300 wanted assets, half with no idea, keep how they end and their family, and queue nothing", async () => {
    const { at, glass } = harbour();
    answer(at, "idea", "ready", glass);
    const queue = queueOf(at);
    const rows = Array.from({ length: 300 }, (_, n) => ({
      name: `wanted-${n}`,
      kind: "prop",
      prompt: `Prop ${n}`,
      entries: n % 2 ? [glass] : [],
      ...(n % 2 ? {} : { ends_as: n % 4 ? "3d" : "2d", family: "Dock props", variant_of: "crate" }),
      ...(n === 0 ? { needs_picture: true } : {}),
    }));
    const done = thurcast(at, "asset", "propose", fileOf("wanted.json", rows), "--json");
    assert.equal(done.code, 0, done.stderr);
    assert.equal((JSON.parse(done.stdout) as { added: Row[] }).added.length, 300);
    assert.equal(done.stderr.trim().split("\n").length, 1);
    assert.match(done.stderr, /ignored.*needs_picture, variant_of/);

    const { proposals } = answer<{ proposals: Row[] }>(at, "asset", "proposals");
    assert.ok(proposals.every(({ state }) => state === "proposed"));
    assert.deepEqual(
      proposals.slice(0, 3).map(({ ends_as, family }) => [ends_as, family]),
      [
        ["2d", "Dock props"],
        [undefined, undefined],
        ["3d", "Dock props"],
      ],
    );
    assert.deepEqual((await ROUTES["GET /api/proposals"](scopeOf(at))).proposals, proposals);
    assert.deepEqual(queueOf(at), queue);
    const more = rows.map((row) => ({ ...row, name: `more-${row.name}` }));
    assert.match(refusal(at, "asset", "propose", fileOf("more.json", more)).error, /at most 500 assets that wait/);
    const wrong = [{ ...rows[0], ends_as: "4d" }];
    assert.match(refusal(at, "asset", "propose", fileOf("wrong.json", wrong)).error, /ends_as/);
    const typo = [{ name: "bell", kind: "prop", promt: "A bell", entries: [] }];
    assert.match(refusal(at, "asset", "propose", fileOf("typo.json", typo)).error, /prompt.*ignored.*promt/);
  });
});
