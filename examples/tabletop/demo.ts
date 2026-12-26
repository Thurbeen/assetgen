import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { useBulkRoot } from "../../core/src/bulk.ts";
import { type ProjectAsset, readProject, viewsOf } from "../../core/src/project/index.ts";
import type { GpuProbe } from "../../core/src/runner/gpu.ts";
import { addToQueue, initStore } from "../../core/src/runner/queue.ts";
import { runQueue } from "../../core/src/runner/runner.ts";
import type { RunnerEvent } from "../../core/src/runner/schema.ts";
import { type KleinAsset, kleinBatch } from "../../core/src/workers/klein/index.ts";

const USAGE = "usage: node examples/tabletop/demo.ts STORE";
const EXAMPLE = import.meta.dirname;
const WORKER_DIR = join(EXAMPLE, "..", "..", "workers", "klein");
const PYTHON = process.env.THURCAST_KLEIN_PYTHON ?? join(WORKER_DIR, ".venv", "bin", "python");
const LISTENING = /listening on (http:\S+)/;
const WORKER_START_LIMIT_MS = 30_000;
const ROUND = "r1";
const anIdleCardForTheStandIn: GpuProbe = async () => ({ total_vram_mib: 8192, users: [] });

const storeArgument = process.argv[2];
if (!storeArgument) {
  console.error(USAGE);
  process.exit(2);
}
const store = resolve(storeArgument);
if (existsSync(join(store, "_pipeline"))) {
  console.error(`${store} already holds a run: give the demo a new folder`);
  process.exit(1);
}
if (!existsSync(PYTHON)) {
  console.error(`${PYTHON} is not there: run uv sync --locked in workers/klein, or set THURCAST_KLEIN_PYTHON`);
  process.exit(1);
}

const project = readProject(join(EXAMPLE, "project.json"));
const assets: (KleinAsset & ProjectAsset)[] = JSON.parse(readFileSync(join(EXAMPLE, "assets.json"), "utf8"));

function startStandInWorker() {
  const worker = spawn(
    PYTHON,
    [
      join(WORKER_DIR, "worker.py"),
      "--jobs-dir",
      join(store, "_pipeline", "jobs"),
      "--port",
      "0",
      "--model",
      "stand-in",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  const url = new Promise<string>((ready, failed) => {
    worker.stdout.on("data", (chunk) => {
      said += chunk;
      const listening = LISTENING.exec(said);
      if (listening?.[1]) ready(listening[1]);
    });
    worker.stderr.on("data", (chunk) => (said += chunk));
    worker.on("exit", (code) => failed(new Error(`the stand-in worker ended with exit code ${code}: ${said}`)));
    setTimeout(
      () => failed(new Error(`the stand-in worker did not listen within ${WORKER_START_LIMIT_MS} ms: ${said}`)),
      WORKER_START_LIMIT_MS,
    ).unref();
  });
  return { url, stop: () => worker.kill() };
}

const show = async (event: RunnerEvent) =>
  console.log(`${event.type.replace("thurcast.", "").padEnd(16)} ${event.subject}`);

const drawnViews = (asset: ProjectAsset) =>
  viewsOf(project, asset).filter((view) =>
    existsSync(
      join(
        store,
        asset.id,
        view === "front" ? join("concept", ROUND, "concept.png") : join("views", ROUND, `concept_${view}.png`),
      ),
    ),
  );

function writeDashboardFiles() {
  const rows = assets.map((asset) => {
    const present = drawnViews(asset);
    const status =
      present.length === viewsOf(project, asset).length ? "covered" : present.length ? "partial" : "missing";
    return { id: asset.id, kind: asset.kind, status, round: ROUND, present };
  });
  const pipeline = join(store, "_pipeline");
  writeFileSync(join(pipeline, "coverage.json"), JSON.stringify({ rows }, null, 2));
  const passedTheRunnersChecks = rows.flatMap((row) =>
    row.present.map((view) => ({ asset: row.id, view, round: ROUND })),
  );
  writeFileSync(join(pipeline, "qa-reviewed.json"), JSON.stringify(passedTheRunnersChecks, null, 2));
  const dashboard = {
    title: project.name,
    store,
    project_config: join(EXAMPLE, "project.json"),
    progress: { coverage: "_pipeline/coverage.json" },
    qa: { reviewed: "_pipeline/qa-reviewed.json" },
    review: { decisions: "_pipeline/approvals.json" },
  };
  writeFileSync(join(pipeline, "dashboard.json"), JSON.stringify(dashboard, null, 2));
}

mkdirSync(store, { recursive: true });
useBulkRoot(store, undefined);
initStore(store);
const worker = startStandInWorker();
try {
  addToQueue(
    store,
    kleinBatch({
      name: "tabletop-1",
      project: project.name,
      round: ROUND,
      url: await worker.url,
      profile: project,
      assets,
      gates: { concept: "checks", views: "checks" },
    }),
  );
  const report = await runQueue({ store, publish: show, gpu: anIdleCardForTheStandIn, gpuLock: "", commit: "demo" });
  for (const failure of report.failed) console.error(`${failure.asset}/${failure.stage}: ${failure.error}`);
  writeDashboardFiles();
  console.log(
    `${report.ok ? "ok" : "FAILED"}: ${report.ran} jobs ran; dashboard config in ${store}/_pipeline/dashboard.json`,
  );
  process.exitCode = report.ok ? 0 : 1;
} finally {
  worker.stop();
}
