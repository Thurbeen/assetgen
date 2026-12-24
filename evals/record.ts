import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { brief, type Call } from "./report.ts";

const [log, program, ...args] = process.argv.slice(2);
if (!log || !program) throw new Error("usage: record.ts LOG PROGRAM [ARGS...]");

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const done = spawnSync(program, args, { stdio: ["inherit", "pipe", "pipe"], maxBuffer: MAX_OUTPUT_BYTES });
process.stdout.write(done.stdout);
process.stderr.write(done.stderr);

const code = done.status ?? 1;
const quoted = args.map((arg) => (/^[\w./:=@,+-]+$/.test(arg) ? arg : JSON.stringify(arg)));
const said = code === 0 ? "" : brief(done.stderr.toString() || done.stdout.toString());
const call: Call = { command: ["thurcast", ...quoted].join(" "), code, said };
appendFileSync(log, `${JSON.stringify(call)}\n`);
process.exitCode = code;
