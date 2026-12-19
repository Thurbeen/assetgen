import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decode } from "fast-png";
import { envVar } from "../src/compat.ts";
import { busyUsers, nvidiaSmiProbe } from "../src/runner/gpu.ts";
import { GPU_LOCK_NAME, lock } from "../src/runner/lock.ts";
import { ALPHA_CUTOFF } from "../src/stages/cutout/checks.ts";
import { cutout } from "../src/stages/cutout/stage.ts";

const USAGE = `usage: node scripts/cutout-parity.ts SAMPLE [--cuda]

  SAMPLE   a folder of folders, each with concept.png and the reference cutout.png (RGBA)
  --cuda   run on the CUDA execution provider, holding the runner's GPU lock; refused while another process uses the card

prints, as JSON, the per-pixel alpha difference and the silhouette overlap of each new matte against its reference`;

const [sample, ...flags] = process.argv.slice(2);
if (!sample || flags.some((flag) => flag !== "--cuda")) {
  console.error(USAGE);
  process.exit(2);
}
const onGpu = flags.includes("--cuda");

type Comparison = { mean_alpha_difference: number; worst_alpha_difference: number; silhouette_overlap: number };

function alphaOf(path: string): { width: number; height: number; alpha: Uint8Array } {
  const png = decode(readFileSync(path));
  const alpha = Uint8Array.from(
    { length: png.width * png.height },
    (_, pixel) => png.data[pixel * png.channels + png.channels - 1] as number,
  );
  return { width: png.width, height: png.height, alpha };
}

function compare(matte: Uint8Array, reference: Uint8Array): Comparison {
  let total = 0;
  let worst = 0;
  let both = 0;
  let either = 0;
  for (let pixel = 0; pixel < matte.length; pixel++) {
    const [ours, theirs] = [matte[pixel] as number, reference[pixel] as number];
    const difference = Math.abs(ours - theirs);
    total += difference;
    worst = Math.max(worst, difference);
    if (ours >= ALPHA_CUTOFF && theirs >= ALPHA_CUTOFF) both += 1;
    if (ours >= ALPHA_CUTOFF || theirs >= ALPHA_CUTOFF) either += 1;
  }
  return {
    mean_alpha_difference: total / matte.length,
    worst_alpha_difference: worst,
    silhouette_overlap: either === 0 ? 1 : both / either,
  };
}

const gpuLock = onGpu
  ? await lock(envVar(process.env, "GPU_LOCK") || GPU_LOCK_NAME, `cutout-parity pid ${process.pid}`)
  : undefined;
const work = mkdtempSync(join(tmpdir(), "assetsmith-cutout-parity-"));
try {
  if (onGpu) {
    const users = busyUsers(await nvidiaSmiProbe()());
    if (users.length > 0)
      throw new Error(
        `the GPU is in use by ${users.map((user) => `${user.name} (pid ${user.pid}, ${user.used_mib} MiB)`).join(", ")}`,
      );
  }
  const rows = [];
  for (const name of readdirSync(sample).sort()) {
    const reference = join(sample, name, "cutout.png");
    if (!existsSync(reference)) continue;
    const dir = join(work, name);
    mkdirSync(join(dir, "inputs"), { recursive: true });
    mkdirSync(join(dir, "out"));
    copyFileSync(join(sample, name, "concept.png"), join(dir, "inputs", "concept.png"));
    const job = {
      version: 2 as const,
      job_key: "0".repeat(64),
      asset: name,
      round: "parity",
      stage: "cutout",
      inputs: { "concept.png": { path: "inputs/concept.png", sha256: "0".repeat(64) } },
      params: {},
      tool: { name: "assetsmith-cutout", version: "parity" },
      image: null,
      assetgen_commit: "parity",
      output_dir: "out",
    };
    const result = await cutout({ dir, job, holdsGpu: onGpu, workers: {} });
    const ours = alphaOf(join(dir, "out", "concept.matte.png"));
    const theirs = alphaOf(reference);
    if (ours.width !== theirs.width || ours.height !== theirs.height)
      throw new Error(
        `${name}: the reference is ${theirs.width}x${theirs.height}, the matte ${ours.width}x${ours.height}`,
      );
    const measured = (result.metrics["images"] as Record<string, { inference_ms: number; duration_ms: number }>)[
      "concept.png"
    ];
    rows.push({
      image: name,
      width: ours.width,
      height: ours.height,
      ...compare(ours.alpha, theirs.alpha),
      inference_ms: measured?.inference_ms,
      duration_ms: measured?.duration_ms,
      model_load_ms: result.metrics["model_load_ms"],
      execution_provider: result.metrics["execution_provider"],
      model_revision: result.model_revision,
    });
  }
  console.log(JSON.stringify(rows, null, 1));
} finally {
  rmSync(work, { recursive: true, force: true });
  await gpuLock?.release();
}
