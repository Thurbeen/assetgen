import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const folder = process.env.STORE_READS_LOG as string;
const store = process.env.STORE_READS_OF as string;
const log = join(folder, "reads.jsonl");
const hold = join(folder, "hold");
const HOLD_CHECK_MS = 10;
const { readFileSync, appendFileSync, existsSync } = fs;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

function readAndLog(...args: Parameters<typeof readFileSync>) {
  const content = readFileSync(...args);
  const path = String(args[0]);
  if (path.startsWith(`${store}/`)) {
    appendFileSync(log, `${JSON.stringify({ path, bytes: Buffer.byteLength(content) })}\n`);
    while (path.endsWith("/manifest.json") && existsSync(hold)) Atomics.wait(sleeper, 0, 0, HOLD_CHECK_MS);
  }
  return content;
}

fs.readFileSync = readAndLog as typeof readFileSync;
syncBuiltinESMExports();
