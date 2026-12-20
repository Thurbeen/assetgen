import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { stampFile } from "../../core/src/stamp.ts";
import { Browser, findChromium, markedPng, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const CONCEPT_PROMPT = "A made-up teapot whose lid is a small cloud. Plain grey background, soft light.";
const ADAPTER_SHA = "ab".repeat(32);
const SHA = "cd".repeat(32);
const UNRECORDED_FILE = "views/r7/concept_right.png";
const FILE_STAMP = {
  run: "props-7",
  round: "r7",
  stage: "views",
  asset: "teapot",
  job_key: "ef".repeat(32),
  params_sha256: "12".repeat(32),
  tool: { name: "views", version: "1.0.0" },
  tool_versions: { views: "1.0.0" },
};

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const v2Stage = (stage: Record<string, unknown>) => ({
  state: "produced",
  job_key: SHA,
  inputs: {},
  params: {},
  tool: { name: "klein", version: "1.0.0" },
  image: null,
  outputs: {},
  metrics: {},
  provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "" },
  ...stage,
});

function buildStore(root: string): string {
  const store = join(root, "store");
  const files = [
    "concept/r1/concept.png",
    "views/r1/concept_back.png",
    "views/r1/concept_left.png",
    "cutout/r1/cutout.png",
  ];
  for (const file of [...files, UNRECORDED_FILE]) {
    mkdirSync(join(store, "teapot", dirname(file)), { recursive: true });
    writeFileSync(join(store, "teapot", file), markedPng(64, 80));
  }
  stampFile(join(store, "teapot", UNRECORDED_FILE), FILE_STAMP);
  writeJson(join(store, "teapot", "manifest.json"), {
    version: 2,
    project: "Example",
    id: "teapot",
    kind: "prop",
    rounds: {
      r1: {
        created_at: "2026-01-01T10:00:00Z",
        stages: {
          concept: v2Stage({
            inputs: { "adapter/clay.safetensors": ADAPTER_SHA },
            params: {
              model: "klein-4b",
              seed: 41,
              width: 512,
              height: 640,
              steps: 4,
              draws: [{ output: "concept.png", prompt: CONCEPT_PROMPT, references: [] }],
            },
            outputs: { "concept/r1/concept.png": SHA },
            provenance: {
              model_revision: "rev-0001",
              tool_versions: { klein: "1.0.0" },
              seed: 41,
              assetgen_commit: "",
            },
          }),
          views: v2Stage({
            tool: { name: "views", version: "1.0.0" },
            inputs: { "concept/concept.png": SHA },
            params: { profile: "generic", seed: 2, steps: 4, guidance: 3.5, width: 768, height: 1024 },
            metrics: {
              model: "flux2-klein-4b",
              prompts: { "concept_back.png": "Seen from behind.", "concept_left.png": "Seen from its left." },
            },
            outputs: { "views/r1/concept_back.png": SHA, "views/r1/concept_left.png": SHA },
          }),
          cutout: v2Stage({ outputs: { "cutout/r1/cutout.png": SHA } }),
        },
      },
      r0: {
        created_at: "2025-12-01T10:00:00Z",
        stages: {
          views: v2Stage({
            metrics: { sides: ["back", "left"], prompts: ["An older back.", "An older left."] },
            outputs: { "views/r0/concept_left.png": SHA },
          }),
        },
      },
    },
  });
  writeJson(join(store, "_pipeline", "coverage.json"), {
    total: 1,
    covered: 1,
    partial: 0,
    missing: 0,
    rows: [{ id: "teapot", kind: "prop", status: "covered", round: "r1", present: ["front", "back", "left"] }],
  });
  return store;
}

type Provenance = {
  stage: string;
  round: string;
  prompt: string | null;
  model: string | null;
  revision: string | null;
  seed: number | null;
  steps: number | null;
  guidance: number | null;
  width: number | null;
  height: number | null;
  references: string[];
  adapters: { name: string; sha256: string }[];
  rules: string[];
  stamp: typeof FILE_STAMP | null;
  stampMissing: boolean;
  rerun: boolean;
};

describe("the prompt and generation details of an image", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  const provenance = (path: string) => fetch(`${base}/p/example/api/provenance?path=${encodeURIComponent(path)}`);

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-provenance-"));
    const store = buildStore(root);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      projects: [
        {
          id: "example",
          name: "Example",
          store,
          progress: { coverage: "_pipeline/coverage.json" },
          review: { decisions: "_pipeline/approvals.json" },
        },
      ],
    });
    ({ server, base } = await startDashboard(["--config", config]));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("a drawn image gives the exact prompt of its draw, its seed, model, size, steps and adapters", async () => {
    const response = await provenance("teapot/concept/r1/concept.png");
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()) as Provenance, {
      asset: "teapot",
      stage: "concept",
      round: "r1",
      prompt: CONCEPT_PROMPT,
      model: "klein-4b",
      revision: "rev-0001",
      seed: 41,
      steps: 4,
      guidance: null,
      width: 512,
      height: 640,
      references: [],
      adapters: [{ name: "clay", sha256: ADAPTER_SHA }],
      rules: [],
      stamp: null,
      stampMissing: true,
      rerun: false,
    });
  });

  test("a file the manifest does not name gives the provenance it carries", async () => {
    const found = (await (await provenance(`teapot/${UNRECORDED_FILE}`)).json()) as Provenance;
    assert.deepEqual(
      [found.stage, found.round, found.prompt, found.stamp, found.stampMissing],
      ["views", "r7", null, FILE_STAMP, false],
    );
  });

  test("a view gives the prompt recorded for its file, and one drawn before that the prompt of its side", async () => {
    const found = (await (await provenance("teapot/views/r1/concept_left.png")).json()) as Provenance;
    assert.deepEqual(
      [found.prompt, found.model, found.guidance, found.references, found.rules],
      ["Seen from its left.", "flux2-klein-4b", 3.5, ["concept/concept.png"], ["profile generic"]],
    );
    const older = (await (await provenance("teapot/views/r0/concept_left.png")).json()) as Provenance;
    assert.equal(older.prompt, "An older left.");
  });

  test("an image whose stage recorded no prompt says so, and a path outside the store is refused", async () => {
    const cutout = (await (await provenance("teapot/cutout/r1/cutout.png")).json()) as Provenance;
    assert.equal(cutout.prompt, null);
    assert.equal((await provenance("teapot/concept/r9/concept.png")).status, 404);
    assert.equal((await provenance("../teapot/concept/r1/concept.png")).status, 404);
  });

  const chromium = findChromium();
  test("the image detail and the full-screen view show the prompt, collapsible and copyable, and the seed", {
    skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(chromium as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await browser.open(
        `${base}/p/example/review/all?asset=teapot`,
        "document.querySelector('.panel .provenance pre')",
      );
      const panel = await browser.evaluate<{
        title: string;
        prompt: string;
        open: boolean;
        seed: string;
        copy: boolean;
        cards: number;
        notice: string;
      }>(`(() => {
        const box = document.querySelector('.panel .provenance');
        return {
          title: box.querySelector('summary').textContent.trim(),
          prompt: box.querySelector('pre').textContent,
          open: box.open,
          seed: [...box.querySelectorAll('dt')].find((dt) => dt.textContent === 'Seed')?.nextElementSibling.textContent,
          copy: Boolean(box.querySelector('[data-action=copy-prompt]')),
          cards: document.querySelectorAll('.views .provenance, .asset-card .provenance').length,
          notice: box.querySelector('.stamp-missing')?.textContent.trim() ?? '',
        };
      })()`);
      assert.match(panel.notice, /carries no provenance of its own/);
      assert.deepEqual(
        { ...panel, notice: undefined },
        {
          title: "Provenance",
          prompt: CONCEPT_PROMPT,
          open: false,
          seed: "41",
          copy: true,
          cards: 0,
          notice: undefined,
        },
      );
      await browser.evaluate("document.querySelector('.stage [data-lightbox]').click()");
      await browser.until("document.querySelector('#lightbox .provenance pre')", "the prompt in the full-screen view");
      assert.equal(
        await browser.evaluate("document.querySelector('#lightbox .provenance pre').textContent"),
        CONCEPT_PROMPT,
      );
      await browser.key("ArrowRight");
      await browser.until(
        "document.querySelector('#lightbox .provenance pre')?.textContent === 'Seen from behind.'",
        "the prompt of the next view",
      );
    } finally {
      await browser.close();
    }
  });
});
