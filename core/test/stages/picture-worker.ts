import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { encodeRgb } from "../../src/image/pixels.ts";
import { PICTURES } from "./pictures.ts";

const jobPath = process.argv[2] ?? "";
const dir = dirname(jobPath);
const job = JSON.parse(readFileSync(jobPath, "utf8")) as {
  job_key: string;
  output_dir: string;
  params: { picture: string };
};
const picture = PICTURES[job.params.picture];
if (!picture) throw new Error(`no picture ${job.params.picture}`);
const bytes = encodeRgb(picture());
mkdirSync(join(dir, job.output_dir), { recursive: true });
writeFileSync(join(dir, job.output_dir, "concept.png"), bytes);
const result = {
  version: 2,
  job_key: job.job_key,
  status: "ok",
  outputs: { "concept.png": createHash("sha256").update(bytes).digest("hex") },
  metrics: {},
  model_revision: null,
  tool_versions: {},
};
writeFileSync(join(dir, "result.json"), JSON.stringify(result));
