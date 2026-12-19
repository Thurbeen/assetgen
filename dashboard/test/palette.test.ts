import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { crc32 } from "node:zlib";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const ACCENTS = ["signal orange", "leaf green", "sky blue"];

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function writeJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
}

type Proposal = {
  id: string;
  status: string;
  at: string;
  note: string;
  changes: Record<string, string>[];
  notified?: Record<string, boolean>;
  sample_round?: string;
};
type Palette = {
  configured: boolean;
  colours: { role: string; name: string; hex: string }[];
  accents: {
    name: string;
    hex: string;
    count: number;
    byKind: Record<string, number>;
    assets: { asset: string; kind: string; source: string; image?: string }[];
  }[];
  proposals: Proposal[];
};

describe("palette overview and proposals", () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;
  const proposalsPath = () => join(store, "_pipeline", "palette-proposals.json");
  const sent = () =>
    existsSync(join(root, "sent")) ? readFileSync(join(root, "sent"), "utf8").split("\0").filter(Boolean) : [];
  const get = async <T>(path: string): Promise<T> => (await fetch(`${base}${path}`)).json() as Promise<T>;
  const propose = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/palette/proposals`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-palette-"));
    store = join(root, "store");
    writeJson(join(store, "_pipeline", "coverage.json"), {
      rows: [
        { id: "ghoul", kind: "folk", status: "covered", round: "p1", present: ["front"] },
        { id: "urn", kind: "prop", status: "covered", round: "p1", present: ["front"] },
        { id: "crate", kind: "prop", status: "missing", present: [] },
      ],
    });
    writeJson(join(store, "_pipeline", "manifests", "p1.json"), {
      round: "p1",
      assets: [
        { id: "ghoul", kind: "folk", accent: "leaf green" },
        { id: "urn", kind: "prop", accent: "leaf green" },
      ],
    });
    for (const asset of ["ghoul", "urn"]) {
      mkdirSync(join(store, asset, "work", "p1"), { recursive: true });
      writeFileSync(join(store, asset, "work", "p1", "concept.png"), PNG);
    }
    writeJson(proposalsPath(), {
      version: 1,
      generator: { sampler: "kept" },
      proposals: [
        { id: "pp-0", status: "rejected", changes: "not a list" },
        {
          id: "pp-1",
          at: "2026-12-14T10:00:00+00:00",
          status: "sampled",
          note: "earlier",
          changes: [{ op: "remove", role: "Base", name: "slate grey" }],
          sample_round: "pal2",
        },
      ],
    });
    const notify = join(root, "notify");
    writeFileSync(notify, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a" >> "${join(root, "sent")}"; done\n`);
    chmodSync(notify, 0o755);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      store,
      title: "Fixture",
      progress: { coverage: "_pipeline/coverage.json", manifests: "_pipeline/manifests" },
      palette: {
        colours: [
          { role: "Base", name: "ink black", hex: "#0b0a0d" },
          { role: "Base", name: "slate grey", hex: "#2b2a2e" },
          { role: "Regular", name: "plum violet", hex: "#4a2c55" },
        ],
        accents: [
          { name: "signal orange", hex: "#ff5a1f" },
          { name: "leaf green", hex: "#7cff3a" },
          { name: "sky blue", hex: "#3a7bff" },
        ],
        assign: "crc32",
        proposals: "_pipeline/palette-proposals.json",
        notify: [{ name: "images", command: [notify, "concept-images"], intro: "Palette proposal." }],
      },
    });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], { stdio: "ignore" });
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        await fetch(`${base}/api/summary`);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  });

  after(() => {
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the overview is the landing page and Fleet is absent when not configured", async () => {
    for (const path of ["/", "/overview"]) assert.equal((await fetch(`${base}${path}`)).status, 200, path);
    assert.equal((await get<{ fleet: boolean; palette: boolean }>("/api/summary")).fleet, false);
    assert.equal((await get<{ palette: boolean }>("/api/summary")).palette, true);
    assert.equal((await fetch(`${base}/fleet`)).status, 404);
    assert.equal((await fetch(`${base}/api/fleet`)).status, 404);
  });

  test("the palette lists named swatches and how accents spread over assets and kinds", async () => {
    const palette = await get<Palette>("/api/palette");
    assert.equal(palette.configured, true);
    assert.deepEqual(
      palette.colours.map((c) => c.name),
      ["ink black", "slate grey", "plum violet"],
    );
    const leaf = palette.accents.find((a) => a.name === "leaf green");
    assert.equal(leaf?.hex, "#7cff3a");
    assert.deepEqual(leaf?.byKind, {
      folk: 1,
      prop: 1,
      ...(ACCENTS[crc32("crate") % 3] === "leaf green" ? { prop: 2 } : {}),
    });
    assert.deepEqual(
      leaf?.assets.filter((a) => a.source === "drawn").map((a) => [a.asset, a.image]),
      [
        ["ghoul", "ghoul/work/p1/concept.png"],
        ["urn", "urn/work/p1/concept.png"],
      ],
    );
    const planned = palette.accents.find((a) => a.name === ACCENTS[crc32("crate") % 3]);
    assert.ok(planned?.assets.some((a) => a.asset === "crate" && a.source === "planned"));
    assert.equal(
      palette.accents.reduce((sum, a) => sum + a.count, 0),
      3,
    );
  });

  test("a proposal is appended atomically, keeps the generator's statuses and sends one message", async (t) => {
    const oldFile = openSync(proposalsPath(), "r");
    t.after(() => closeSync(oldFile));
    const res = await propose({
      note: "/compact warmer bases",
      changes: [
        { op: "adjust", role: "Base", name: "slate grey", hex: "#3a3236" },
        { op: "add", role: "Regular", name: "ash rose", hex: "#7a4b55" },
        { op: "remove", role: "Regular", name: "plum violet" },
        { op: "accent", name: "leaf green", hex: "#5ee82a" },
        { op: "reassign", kind: "prop", accent: "signal orange" },
        { op: "reassign", asset: "ghoul", accent: "sky blue" },
        { op: "spread", text: "favour greens for props" },
      ],
    });
    assert.equal(res.status, 200);
    const created = (await res.json()) as Proposal;
    assert.match(created.id, /^pp-\d+$/);
    assert.notEqual(created.id, "pp-1");
    const file = JSON.parse(readFileSync(proposalsPath(), "utf8")) as { proposals: Proposal[] };
    assert.equal(file.proposals[1].status, "sampled");
    assert.equal(file.proposals[1].sample_round, "pal2");
    assert.deepEqual(
      (file as unknown as { generator: unknown }).generator,
      { sampler: "kept" },
      "keys the generator added are kept",
    );
    const saved = file.proposals.at(-1);
    assert.equal(saved?.status, "proposed");
    assert.equal(saved?.changes.length, 7);
    assert.deepEqual(saved?.notified, { images: true });
    assert.notEqual(
      statSync(proposalsPath()).ino,
      fstatSync(oldFile).ino,
      "written to a new file, then renamed over the old one",
    );
    assert.deepEqual(
      readdirSync(join(store, "_pipeline")).filter((f) => f.endsWith(".tmp")),
      [],
    );
    const messages = sent();
    assert.equal(messages[0], "concept-images");
    assert.equal(messages.length, 2, "one message");
    assert.match(messages[1], new RegExp(`${created.id}`));
    assert.ok(!messages[1].startsWith("/"));
    const listed = (await get<Palette>("/api/palette")).proposals;
    assert.deepEqual(
      listed.map((p) => [p.id, p.status]),
      [
        ["pp-0", "rejected"],
        ["pp-1", "sampled"],
        [created.id, "proposed"],
      ],
    );
    assert.deepEqual(listed[0].changes, [], "a malformed proposal from the file is shown without its changes");
  });

  test("malformed or cross-origin proposals are refused and write nothing", async () => {
    const before = readFileSync(proposalsPath(), "utf8");
    for (const body of [
      null,
      {},
      { changes: [] },
      { changes: [{ op: "add", role: "Base", name: "x", hex: "red" }] },
      { changes: [{ op: "explode" }] },
      { changes: [{ op: "reassign", accent: "leaf green" }] },
      { changes: [{ op: "accent", name: "no such accent", hex: "#123456" }] },
      { changes: [{ op: "reassign", asset: "no-such-asset", accent: "leaf green" }] },
      { changes: [{ op: "reassign", kind: "no-such-kind", accent: "leaf green" }] },
      { changes: [{ op: "remove", role: "Base", name: "no such colour" }] },
      { changes: [{ op: "adjust", role: "Regular", name: "ink black", hex: "#123456" }] },
    ]) {
      assert.equal((await propose(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(
      (await propose({ note: "x", changes: [{ op: "spread", text: "more blue" }] }, { Origin: "http://evil.test" }))
        .status,
      403,
    );
    assert.equal(readFileSync(proposalsPath(), "utf8"), before);
  });
});
