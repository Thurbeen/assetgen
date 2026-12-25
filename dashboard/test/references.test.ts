import assert from "node:assert/strict";
import { type ChildProcess, execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { animatedGif, flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { loadDashboard } from "../src/config.ts";
import { pickProject } from "../src/steps.ts";
import { startDashboard } from "./dashboard-server.ts";

const SECRET = "s3cret-for-ideas";
const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");

type Entry = {
  id: string;
  title: string;
  kind: string;
  state: string;
  group: string;
  note: string;
  added_by: string;
  pinned: boolean;
  duplicate?: boolean;
  url?: string;
  still_urls?: string[];
  used_by: { directions: number[]; assets: string[] };
};
type Library = {
  entries: Entry[];
  groups: { name: string; entries: number }[];
  leading: string[];
  missing: string[];
  limits: Record<string, number>;
};
type Direction = { version: number; state: string; rules: { style: string } };
type Answer<Body> = { status: number; body: Body & { error?: string; code?: string } };

describe("the ideas of a project over the API and the command line", () => {
  const world = makeWorld();
  const root = tempDir("ideas");
  const config = join(root, "dashboard.json");
  let server: ChildProcess;
  let base: string;
  let origin: string;

  before(async () => {
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "orchard", name: "Orchard", store: world.store }],
        fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, orchestration: true },
      }),
    );
    const dashboard = await startDashboard(["--config", config], { env: world.env });
    server = dashboard.server;
    origin = dashboard.base;
    base = `${origin}/p/orchard`;
  });
  after(() => server?.kill());

  const fromThePage = () => ({ origin, "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET });
  async function send<Body = Entry>(
    path: string,
    body: unknown,
    headers: Record<string, string> = fromThePage(),
  ): Promise<Answer<Body>> {
    const raw = body instanceof Uint8Array;
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": raw ? "application/octet-stream" : "application/json", ...headers },
      body: raw ? new Uint8Array(body) : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Answer<Body>["body"] };
  }
  const read = async <Body>(path: string) => (await (await fetch(`${base}${path}`)).json()) as Body;
  const library = () => read<Library>("/api/references");

  const cli = <Body>(...args: string[]) =>
    new Promise<{ code: number; body: Body; error: string }>((done) => {
      const command = execFile(
        process.execPath,
        [CLI, ...args, "--config", config, "--json"],
        { env: world.env },
        (_failed, stdout, error) =>
          done({ code: command.exitCode ?? -1, body: (stdout ? JSON.parse(stdout) : {}) as Body, error }),
      );
    });

  test("from an empty library to a first asset drawn from a confirmed direction", async () => {
    const empty = await library();
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.limits.pinned, 6);
    assert.match(empty.missing.join(), /no idea yet/);

    const picture = await send(
      "/api/references/upload?title=Clay%20pot&group=Pottery&tag=clay&tag=warm",
      await flatPng("#d9541e"),
    );
    assert.equal(picture.status, 200, JSON.stringify(picture.body));
    assert.deepEqual(
      [picture.body.title, picture.body.group, picture.body.kind, picture.body.state, picture.body.duplicate],
      ["Clay pot", "Pottery", "image", "draft", false],
    );
    const idea = await send("/api/references", { title: "Harbour", note: "Lamps on wet stone", group: "Harbour" });
    assert.deepEqual([idea.body.kind, idea.body.state], ["text", "draft"]);

    const early = await send("/api/assets/create", {
      id: "kettle",
      kind: "prop",
      prompt: "A kettle",
      entries: [picture.body.id],
    });
    assert.equal(early.status, 409);
    assert.match(early.body.error ?? "", /is a draft/);

    const ready = await send("/api/references/edit", { id: picture.body.id, state: "ready", pinned: true });
    assert.deepEqual([ready.status, ready.body.pinned], [200, true]);
    const draft = await read<{ style: string; palette: { hex: string }[] }>("/api/direction/draft");
    assert.deepEqual(
      draft.palette.map(({ hex }) => hex),
      ["#d9541e"],
    );
    const proposed = await send<Direction>("/api/direction/propose", draft);
    assert.deepEqual([proposed.body.version, proposed.body.state], [1, "proposed"]);
    const confirmed = await send<Direction>("/api/direction/decide", { version: 1, decision: "confirmed" });
    assert.equal(confirmed.body.state, "confirmed");

    const created = await send<{ batch: string; direction: number; entries: string[] }>("/api/assets/create", {
      id: "kettle",
      kind: "prop",
      prompt: "A kettle",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual([created.body.direction, created.body.entries], [1, [picture.body.id]]);

    const drawn = { state: "produced", params: { draws: [{ output: "design-1.png", prompt: "A kettle" }] } };
    const file = "preview/r1/design-1.png";
    mkdirSync(join(world.store, "kettle"), { recursive: true });
    writeFileSync(
      join(world.store, "kettle", "manifest.json"),
      JSON.stringify({ version: 2, rounds: { r1: { stages: { preview: { ...drawn, outputs: { [file]: "0" } } } } } }),
    );
    const rules = async () => (await read<{ rules: string[] }>(`/api/provenance?path=kettle/${file}`)).rules;
    assert.deepEqual(await rules(), ["direction 1", `ideas ${picture.body.id}`]);
    const { origin } = await read<{ origin: { direction: number; entries: { id: string; title: string }[] } }>(
      "/api/asset/origin?id=kettle",
    );
    assert.deepEqual([origin.direction, origin.entries.map(({ id }) => id)], [1, [picture.body.id]]);
    assert.deepEqual(await read("/api/asset/origin?id=made-by-hand"), { origin: null });
    const broken = join(world.store, "_pipeline", "queue", "broken.json");
    writeFileSync(broken, "{}");
    assert.deepEqual(await rules(), [], "one unreadable batch hides the direction, not the image's record");
    rmSync(broken);

    const project = loadDashboard(config, undefined).projects[0];
    assert.ok(project);
    assert.equal(pickProject(project, "kettle").name, "Generic");
    assert.throws(() => pickProject(project, "made-by-hand"), /no project_config/);

    const after = await library();
    const used = after.entries.find(({ id }) => id === picture.body.id);
    assert.deepEqual(used?.used_by, { directions: [1], assets: ["kettle"], links: [] });
    assert.deepEqual(after.groups, [
      { name: "Pottery", entries: 1 },
      { name: "Harbour", entries: 1 },
    ]);
  });

  test("a GIF is served as it came, with headers that stop it from running as a page", async () => {
    const bytes = await animatedGif(["#112233", "#ddccbb"]);
    const added = await send("/api/references/upload?title=Spin", bytes);
    assert.equal(added.body.kind, "gif");
    const served = await fetch(`${origin}${added.body.url}`);
    assert.equal(served.headers.get("content-type"), "image/gif");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");
    assert.match(served.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), bytes);
    assert.equal((await fetch(`${origin}${added.body.still_urls?.[0]}`)).headers.get("content-type"), "image/png");
    assert.equal((await fetch(`${base}/reference/${added.body.id}/..%2F..%2Freferences.json`)).status, 404);
    assert.equal((await fetch(`${base}/reference/%E0`)).status, 404);
    const again = await send("/api/references/upload?title=Other", bytes);
    assert.deepEqual([again.body.id, again.body.duplicate, again.body.title], [added.body.id, true, "Spin"]);
  });

  test("a refused file says why, with a code and the numbers", async () => {
    const page = await send<{ size?: number }>("/api/references/upload", Buffer.from("<html></html>"));
    assert.deepEqual([page.status, page.body.code], [415, "not-an-image"]);
    const large = await send<{ size: number; limit: number }>("/api/references/upload", Buffer.alloc(21 * 1024 * 1024));
    assert.deepEqual([large.status, large.body.code, large.body.limit], [413, "too-large", 20 * 1024 * 1024]);
    assert.match(large.body.error ?? "", /21 MB: at most 20 MB/);
  });

  test("a write needs the page's header, the secret and the same origin", async () => {
    const idea = { note: "an idea" };
    const { "x-thurcast-secret": _secret, ...noSecret } = fromThePage();
    const { "x-thurcast-fleet": _header, ...noHeader } = fromThePage();
    for (const [path, body] of [
      ["/api/references", idea],
      ["/api/references/upload", await flatPng("#010203")],
      ["/api/references/edit", { id: "0", ...idea }],
      ["/api/references/remove", { id: "0" }],
      ["/api/references/group", { from: "a", to: "b" }],
      ["/api/direction/propose", {}],
      ["/api/direction/decide", {}],
      ["/api/assets/create", {}],
      ["/api/proposals", {}],
      ["/api/proposals/edit", {}],
      ["/api/proposals/create", {}],
      ["/api/asset/link", {}],
      ["/api/asset/unlink", {}],
    ] as const) {
      const locked = await send(path, body, noSecret);
      assert.deepEqual([locked.status, locked.body.code], [401, "secret-required"], path);
      assert.equal((await send(path, body, noHeader)).status, 403, path);
      assert.equal((await send(path, body, { ...fromThePage(), origin: "http://elsewhere.test" })).status, 403, path);
    }
  });

  test("an agent proposes and edits assets; creating them from the list and dismissing one stay with a person", async () => {
    type Row = {
      id: string;
      name: string;
      kind: string;
      prompt: string;
      entries: string[];
      state: string;
      proposed_by: string;
      asset?: string;
    };
    const agent = { ...fromThePage(), "x-thurcast-task": "painter" };
    const idea = await send("/api/references", { title: "Mooring post", note: "A stout post", state: "ready" });
    const proposed = await send<{ added: Row[] }>("/api/proposals", {}, agent);
    const row = proposed.body.added.find(({ name }) => name === "mooring-post");
    assert.ok(row, JSON.stringify(proposed.body));
    assert.equal(row.proposed_by, "Fleet Task painter");
    const edited = await send<Row>("/api/proposals/edit", { id: row.id, name: "old-post" }, agent);
    assert.deepEqual([edited.status, edited.body.name], [200, "old-post"]);

    const shown = ({ id, name, kind, prompt, entries }: Row) => ({ id, name, kind, prompt, entries });
    const rows = [shown(edited.body)];
    for (const [path, body] of [
      ["/api/proposals/create", { rows }],
      ["/api/proposals/create", { rows, statedByThePerson: true }],
      ["/api/proposals/edit", { id: row.id, state: "dismissed" }],
    ] as const) {
      const refused = await send(path, body, agent);
      assert.deepEqual([refused.status, refused.body.code], [403, "person-only"], path);
    }
    type Made = { created: Row[]; refused: { id: string; error: string }[] };
    const stale = await send<Made>("/api/proposals/create", { rows: [shown(row)] });
    assert.deepEqual([stale.body.created, stale.body.refused[0]?.id], [[], row.id]);
    assert.match(stale.body.refused[0]?.error ?? "", /changed since/);
    const made = await send<Made>("/api/proposals/create", { rows });
    assert.deepEqual([made.body.refused, made.body.created[0]?.asset], [[], "old-post"]);
    const { origin: from } = await read<{ origin: { entries: { id: string }[] } }>("/api/asset/origin?id=old-post");
    assert.deepEqual(
      from.entries.map(({ id }) => id),
      [idea.body.id],
    );

    const listed = await cli<{ proposals: Row[] }>("asset", "proposals");
    assert.equal(listed.body.proposals.find(({ id }) => id === row.id)?.state, "created");
    const again = await cli<{ added: Row[] }>("asset", "propose");
    assert.deepEqual([again.code, again.body.added], [0, []], again.error);
    const file = join(root, "rows.json");
    writeFileSync(file, JSON.stringify([{ name: "bell", kind: "prop", prompt: "A bell", entries: [idea.body.id] }]));
    const byHand = await cli<{ added: Row[] }>("asset", "propose", file);
    assert.equal(byHand.body.added[0]?.name, "bell", byHand.error);
    const renamed = await cli<Row>("asset", "edit-proposal", byHand.body.added[0]?.id ?? "", "--name", "ship-bell");
    assert.equal(renamed.body.name, "ship-bell", renamed.error);
  });

  test("the subject of an asset goes through the API and the command line, and its origin names it", async () => {
    type Row = { id: string; subject?: string; entries: string[] };
    const form = (await send("/api/references/upload", await flatPng("#5a3c96"))).body.id as string;
    const paint = (await send("/api/references/upload", await flatPng("#96643c"))).body.id as string;
    for (const id of [form, paint]) await send("/api/references/edit", { id, state: "ready" });
    const asset = { id: "golem", kind: "prop", prompt: "A stone golem", entries: [paint], subject: form };
    assert.equal((await send("/api/assets/create", asset)).status, 200);
    type Origin = { origin: { subject: string | null; entries: { id: string }[] } };
    const { origin } = await read<Origin>("/api/asset/origin?id=golem");
    assert.deepEqual([origin.subject, origin.entries.map(({ id }) => id)], [form, [form, paint]]);

    const made = await cli("asset", "create", "imp", "--kind", "prop", "--prompt", "An imp", "--subject", form);
    assert.equal(made.code, 0, made.error);
    assert.equal((await read<Origin>("/api/asset/origin?id=imp")).origin.subject, form);

    const file = join(root, "subjects.json");
    writeFileSync(
      file,
      JSON.stringify([{ name: "ogre", kind: "prop", prompt: "An ogre", entries: [paint], subject: form }]),
    );
    const [row] = (await cli<{ added: Row[] }>("asset", "propose", file)).body.added;
    assert.deepEqual([row?.subject, row?.entries], [form, [form, paint]]);
    const other = await cli<Row>("asset", "edit-proposal", row?.id ?? "", "--subject", paint);
    assert.equal(other.body.subject, paint, other.error);
    const none = await cli<Row>("asset", "edit-proposal", row?.id ?? "", "--subject", "");
    assert.equal(none.body.subject, undefined, none.error);
  });

  test("the pose of an asset with a subject goes through the API and the command line", async () => {
    const form = (await send("/api/references/upload", await flatPng("#3c965a"))).body.id as string;
    await send("/api/references/edit", { id: form, state: "ready" });
    const posed = (id: string) => [
      "asset",
      "create",
      id,
      "--kind",
      "creature",
      "--prompt",
      "A stag",
      "--subject",
      form,
    ];
    const made = await cli(...posed("stag"), "--pose", "four-legs");
    assert.equal(made.code, 0, made.error);
    type Origin = { origin: { pose: string | null } };
    assert.equal((await read<Origin>("/api/asset/origin?id=stag")).origin.pose, "four-legs");
    assert.notEqual((await cli(...posed("ibex"), "--pose", "sideways")).code, 0);
    const lamp = { id: "lamp", kind: "prop", prompt: "A lamp", entries: [], subject: form, pose: "two-legs" };
    assert.match(String((await send("/api/assets/create", lamp)).body.error), /no pose to choose/);
    const { poses } = await read<{ poses: Record<string, string> }>("/api/references");
    assert.deepEqual(poses, { character: "two-legs", creature: "as-drawn" });
  });

  test("an agent drafts, groups and proposes; marking ready, pinning and confirming stay with a person", async () => {
    const agent = { ...fromThePage(), "x-thurcast-task": "painter" };
    const added = await send("/api/references", { title: "Fog", note: "Thin fog" }, agent);
    assert.equal(added.body.added_by, "Fleet Task painter");
    const { id } = added.body;
    assert.equal((await send("/api/references/edit", { id, note: "Thick fog" }, agent)).status, 200);
    for (const beyond of [{ state: "ready" }, { pinned: true }]) {
      const refused = await send("/api/references/edit", { id, ...beyond }, agent);
      assert.deepEqual([refused.status, refused.body.code], [403, "person-only"]);
    }
    assert.equal((await send("/api/references", { note: "x", state: "ready" }, agent)).status, 403);
    await send("/api/references/edit", { id, state: "ready", group: "Weather" });
    assert.equal((await send("/api/references/group", { from: "Weather", to: "" }, agent)).status, 403);
    const { origin: _page, ...outsideThePage } = fromThePage();
    assert.equal((await send("/api/references/edit", { id, state: "draft" }, outsideThePage)).status, 403);
    assert.equal((await send("/api/references/edit", { id, note: "Changed" }, agent)).status, 403);
    assert.equal((await send("/api/references/remove", { id }, agent)).status, 403);
    const rules = { style: "Cut paper", palette: [], do: [], dont: [] };
    const proposed = await send<Direction>("/api/direction/propose", rules, agent);
    const { version } = proposed.body;
    const decided = await send("/api/direction/decide", { version, decision: "confirmed" }, agent);
    assert.deepEqual([decided.status, decided.body.code], [403, "person-only"]);
  });

  test("a malformed body is refused in words, never as a crash", async () => {
    for (const [path, body] of [
      ["/api/references", { tags: "clay" }],
      ["/api/references", { note: "x", takes: ["smell"] }],
      ["/api/references", { note: "x".repeat(3000) }],
      ["/api/references/edit", { id: 4 }],
      ["/api/references/remove", { id: { toString: 1 } }],
      ["/api/direction/propose", { style: "x", palette: [{ name: "a", hex: "red" }], do: [], dont: [] }],
      ["/api/assets/create", { id: "a", kind: "prop", prompt: 3 }],
      ["/api/proposals", { rows: "all" }],
      ["/api/proposals", { rows: [{ name: "../up", kind: "prop", prompt: "x", entries: [] }] }],
      ["/api/proposals/edit", { id: "a", state: "created" }],
      ["/api/proposals/create", { rows: [] }],
      ["/api/proposals/create", { rows: [{ id: "a" }] }],
      ["/api/assets/create", { id: "n".repeat(260), kind: "prop", prompt: "A pot" }],
    ] as const) {
      const answer = await send(path, body);
      assert.equal(answer.status, 400, `${path} ${JSON.stringify(answer.body)}`);
      assert.ok(answer.body.error);
    }
  });

  test("the command line adds, edits, groups and proposes as an agent does", async () => {
    const file = join(root, "shell.png");
    writeFileSync(file, await flatPng("#3366aa"));
    const added = await cli<Entry>("idea", "add", file, "--title", "Shell", "--group", "Beach", "--tag", "sea");
    assert.equal(added.code, 0, added.error);
    assert.deepEqual([added.body.title, added.body.state], ["Shell", "draft"]);
    const { id } = added.body;
    const idea = await cli<Entry>("idea", "add", "--title", "Dunes", "--note", "Low sun", "--group", "Beach");
    assert.equal(idea.body.kind, "text");
    assert.equal((await cli("idea", "edit", id, "--take", "palette", "--note", "Only the blue")).code, 0);
    assert.deepEqual((await cli("idea", "group", "Beach", "Shore")).body, { group: "Shore", entries: 2 });
    const listed = (await cli<Library>("idea", "list")).body.entries.find((entry) => entry.id === id);
    assert.deepEqual([listed?.note, listed?.group], ["Only the blue", "Shore"]);
    const rules = join(root, "rules.json");
    writeFileSync(rules, JSON.stringify((await cli("direction", "draft")).body));
    assert.equal((await cli<Direction>("direction", "propose", rules)).body.state, "proposed");
    assert.equal((await cli<{ waiting: Direction }>("direction", "show")).body.waiting.state, "proposed");
    const refused = await cli("asset", "create", "teapot", "--kind", "prop", "--prompt", "A teapot", "--use", id);
    assert.equal(refused.code, 1);
    assert.match(refused.error, /is a draft/);
    const created = await cli<{ batch: string }>("asset", "create", "teapot", "--kind", "prop", "--prompt", "A teapot");
    assert.equal(created.code, 0, created.error);
    assert.ok(existsSync(join(world.store, "_pipeline", "queue", `${created.body.batch}.json`)));
    assert.deepEqual((await cli("idea", "remove", id)).body, { removed: id });
    assert.ok(!readFileSync(join(world.store, "_pipeline", "references.json"), "utf8").includes(id));
  });
});
