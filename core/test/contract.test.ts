import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ContractError } from "../src/contract.ts";
import {
  latestDecisions,
  listAssets,
  listLogs,
  readApprovals,
  readBatchManifests,
  readCoverage,
  readManifest,
  readPaletteProposals,
} from "../src/store.ts";
import { parseFindings, parseJob, parseJobResult, parseReviews } from "../src/documents.ts";
import { makeStore } from "./fixture-store.ts";

const SHA = "a".repeat(64);

type Node = Record<string, unknown>;

function at(document: unknown, ...keys: (string | number)[]): Node {
  let node = document;
  for (const key of keys) node = (node as Node)[key];
  assert.ok(node !== null && typeof node === "object", `nothing to edit at ${keys.join("/")}`);
  return node as Node;
}

function edit(path: string, change: (document: unknown) => void) {
  const document: unknown = JSON.parse(readFileSync(path, "utf8"));
  change(document);
  writeFileSync(path, JSON.stringify(document));
}

function rejects(read: () => unknown, field: string, file?: string) {
  assert.throws(read, (error: unknown) => {
    assert.ok(error instanceof ContractError, String(error));
    assert.ok(error.fields.includes(field), `${error.message} should name ${field}`);
    assert.ok(error.message.includes(field));
    if (file) assert.ok(error.message.includes(file), `${error.message} should name ${file}`);
    return true;
  });
}

test("the readers load a store as it is laid out today", () => {
  const store = makeStore();
  assert.deepEqual(listAssets(store), ["crate", "hero"]);

  const hero = readManifest(store, "hero");
  assert.equal(hero.contract, "v1");
  assert.equal(hero.contract === "v1" && hero.manifest.rounds.full?.stages.views?.status, "done");
  const crate = readManifest(store, "crate");
  assert.equal(crate.contract === "v2" && crate.manifest.rounds.r1?.stages.concept?.state, "approved");

  const approvals = readApprovals(store);
  assert.equal(approvals.entries.length, 2);
  assert.deepEqual(
    [...latestDecisions(approvals).values()].map((e) => [e.asset, e.round, e.decision]),
    [["hero", "full", "approved"]],
  );

  const coverage = readCoverage(store);
  assert.deepEqual(
    [coverage.total, coverage.covered, coverage.partial, coverage.missing, coverage.rows.length],
    [2, 1, 1, 0, 2],
  );

  assert.equal(readPaletteProposals(store), undefined);
  assert.deepEqual(
    readBatchManifests(store).map((b) => [b.name, b.manifest.round, b.manifest.assets.length]),
    [["full", "full", 1]],
  );
  assert.deepEqual(listLogs(store), ["full.log"]);
});

test("the last approval entry written for an asset and round wins, each pair apart", () => {
  const store = makeStore();
  const path = join(store, "_pipeline", "approvals.json");
  edit(path, (d) => {
    const entries = at(d).entries as Record<string, unknown>[];
    entries.push({ ...entries[1], asset: "crate", round: "r1" }, { ...entries[0], at: "2026-12-15T11:00:00+00:00" });
  });
  assert.deepEqual(
    [...latestDecisions(readApprovals(store)).values()].map((e) => [e.asset, e.round, e.decision]),
    [
      ["hero", "full", "comment"],
      ["crate", "r1", "approved"],
    ],
  );
  edit(path, (d) => (at(d, "entries", 0).at = "yesterday"));
  rejects(() => readApprovals(store), "/entries/0/at");
});

test("a map key cannot slip a value past the contract", () => {
  const store = makeStore();
  edit(join(store, "hero", "manifest.json"), (d) => (at(d, "rounds", "full", "stages")["extra\n"] = "not a stage"));
  rejects(() => readManifest(store, "hero"), "/rounds/full/stages/extra\n");
  edit(join(store, "crate", "manifest.json"), (d) => (at(d, "rounds")["r2\n"] = 42));
  rejects(() => readManifest(store, "crate"), "/rounds/r2\n");
});

test("a manifest that declares a version other than 2 is rejected on its version alone", () => {
  const store = makeStore();
  edit(join(store, "crate", "manifest.json"), (d) => (at(d).version = 3));
  assert.throws(
    () => readManifest(store, "crate"),
    (error: unknown) => error instanceof ContractError && error.fields.join() === "/version",
  );
  edit(join(store, "hero", "manifest.json"), (d) => (at(d).version = 1));
  assert.throws(
    () => readManifest(store, "hero"),
    (error: unknown) => error instanceof ContractError && error.fields.join() === "/version",
  );
});

test("palette proposals are read when the file is there", () => {
  const store = makeStore();
  const path = join(store, "_pipeline", "palette-proposals.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      proposals: [
        {
          id: "p1",
          at: "2026-12-15T10:00:00+00:00",
          status: "proposed",
          note: "",
          changes: [{ op: "adjust", name: "bone", to: "#eeeeee" }],
          notified: { painter: true },
        },
      ],
    }),
  );
  assert.equal(readPaletteProposals(store)?.proposals[0]?.id, "p1");
  edit(path, (d) => (at(d, "proposals", 0).changes = "none"));
  rejects(() => readPaletteProposals(store), "/proposals/0/changes", "palette-proposals.json");
});

test("a manifest with a missing or mistyped field is rejected with the field named", () => {
  const store = makeStore();
  const hero = join(store, "hero", "manifest.json");
  edit(hero, (d) => delete at(d, "rounds", "full", "stages", "concept").seed);
  rejects(() => readManifest(store, "hero"), "/rounds/full/stages/concept/seed", join("hero", "manifest.json"));
  edit(hero, (d) => {
    at(d, "rounds", "full", "stages", "concept").seed = 7;
    at(d, "rounds", "full", "stages", "views", "files")["views/full/concept_back.png"] = "not-a-sha256";
  });
  rejects(() => readManifest(store, "hero"), "/rounds/full/stages/views/files/views~1full~1concept_back.png");

  const crate = join(store, "crate", "manifest.json");
  edit(crate, (d) => (at(d, "rounds", "r1", "stages", "concept").state = "finished"));
  rejects(() => readManifest(store, "crate"), "/rounds/r1/stages/concept/state");
  edit(crate, (d) => {
    at(d, "rounds", "r1", "stages", "concept").state = "produced";
    delete at(d, "rounds", "r1", "stages", "concept", "provenance").assetgen_commit;
  });
  rejects(() => readManifest(store, "crate"), "/rounds/r1/stages/concept/provenance/assetgen_commit");
  edit(crate, (d) => {
    at(d, "rounds", "r1", "stages", "concept", "provenance").assetgen_commit = "00d5050";
    at(d, "rounds", "r1", "stages", "concept").surprise = true;
  });
  rejects(() => readManifest(store, "crate"), "/rounds/r1/stages/concept/surprise");
});

test("a manifest filed under another asset's folder is rejected", () => {
  const store = makeStore();
  edit(join(store, "hero", "manifest.json"), (d) => (at(d).id = "villain"));
  rejects(() => readManifest(store, "hero"), "/id");
});

test("a manifest that names a file outside its asset folder is rejected", () => {
  const store = makeStore();
  edit(
    join(store, "hero", "manifest.json"),
    (d) => (at(d, "rounds", "full", "stages", "concept").files = { "../crate/concept/r1/concept.png": SHA }),
  );
  rejects(() => readManifest(store, "hero"), "/rounds/full/stages/concept/files/..~1crate~1concept~1r1~1concept.png");
});

test("approvals with a missing or mistyped field are rejected with the field named", () => {
  const store = makeStore();
  const path = join(store, "_pipeline", "approvals.json");
  edit(path, (d) => (at(d, "entries", 1).decision = "rejected"));
  rejects(() => readApprovals(store), "/entries/1/decision", "approvals.json");
  edit(path, (d) => {
    at(d, "entries", 1).decision = "approved";
    delete at(d, "entries", 0).asset;
  });
  rejects(() => readApprovals(store), "/entries/0/asset");
  edit(path, (d) => {
    at(d, "entries", 0).asset = "hero";
    at(d).version = 3;
  });
  rejects(() => readApprovals(store), "/version");
});

test("coverage with a missing or mistyped field is rejected with the field named", () => {
  const store = makeStore();
  const path = join(store, "_pipeline", "coverage.json");
  edit(path, (d) => (at(d).covered = "1"));
  rejects(() => readCoverage(store), "/covered", "coverage.json");
  edit(path, (d) => {
    at(d).covered = 1;
    delete at(d, "rows", 1).status;
  });
  rejects(() => readCoverage(store), "/rows/1/status");
  edit(path, (d) => {
    at(d, "rows", 1).status = "partial";
    at(d, "rows", 0).present = "front";
  });
  rejects(() => readCoverage(store), "/rows/0/present");
});

test("a document that is not JSON, or not there, is rejected with its path", () => {
  const store = makeStore();
  const path = join(store, "_pipeline", "coverage.json");
  writeFileSync(path, "{ not json");
  assert.throws(
    () => readCoverage(store),
    (error: unknown) => error instanceof ContractError && error.message.includes("coverage.json"),
  );
  rmSync(path);
  assert.throws(
    () => readCoverage(store),
    (error: unknown) => error instanceof ContractError && error.message.includes("coverage.json"),
  );
});

test("a job, its result, stage reviews and QA findings are validated on read", () => {
  const job = {
    version: 2,
    job_key: SHA,
    asset: "crate",
    round: "r2",
    stage: "views",
    inputs: { concept: { path: "concept/r1/concept.png", sha256: SHA } },
    params: { sides: ["back"] },
    tool: { name: "klein", version: "1.0.0" },
    image: `sha256:${SHA}`,
    assetgen_commit: "00d5050",
    output_dir: "views/r2",
  };
  assert.equal(parseJob(job, "job.json").stage, "views");
  rejects(
    () => parseJob({ ...job, inputs: { concept: { path: "concept/r1/concept.png" } } }, "job.json"),
    "/inputs/concept/sha256",
    "job.json",
  );

  const result = {
    version: 2,
    job_key: SHA,
    status: "ok",
    outputs: { "views/r2/concept_back.png": SHA },
    metrics: { seconds: 3 },
    model_revision: null,
    tool_versions: { torch: "2.9.0" },
  };
  assert.equal(parseJobResult(result, "result.json").status, "ok");
  rejects(() => parseJobResult({ ...result, status: "maybe" }, "result.json"), "/status");

  const reviews = {
    version: 2,
    entries: [
      {
        asset: "crate",
        round: "r1",
        stage: "concept",
        decision: "redo",
        comment: "lid is open",
        outputs: { "concept/r1/concept.png": SHA },
        by: "person",
        at: "2026-12-15T10:00:00+00:00",
      },
    ],
  };
  assert.equal(parseReviews(reviews, "reviews.json").entries.length, 1);
  rejects(
    () =>
      parseReviews(
        { version: 2, entries: [{ ...reviews.entries[0], outputs: { "concept/r1/concept.png": "short" } }] },
        "reviews.json",
      ),
    "/entries/0/outputs/concept~1r1~1concept.png",
  );

  const findings = {
    version: 2,
    findings: [
      {
        id: "f1",
        asset: "crate",
        round: "r1",
        stage: "concept",
        source: "qa",
        severity: "major",
        status: "open",
        what: "lid is open",
        at: "2026-12-15T10:00:00+00:00",
      },
    ],
  };
  assert.equal(parseFindings(findings, "findings.json").findings[0]?.status, "open");
  rejects(
    () => parseFindings({ version: 2, findings: [{ ...findings.findings[0], severity: 3 }] }, "findings.json"),
    "/findings/0/severity",
  );
});

test("a comment may list the approved views it reopens, as view names", () => {
  const store = makeStore();
  const path = join(store, "_pipeline", "approvals.json");
  edit(path, (d) => (at(d, "entries", 1).reopens = ["top"]));
  assert.deepEqual(readApprovals(store).entries[1]?.reopens, ["top"]);
  edit(path, (d) => (at(d, "entries", 1).reopens = "top"));
  rejects(() => readApprovals(store), "/entries/1/reopens");
});
