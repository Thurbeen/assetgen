import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { programOnPath, PYTHONS, ROOT, runInSandbox } from "./sandbox.ts";
import { SCENARIOS } from "./scenarios.ts";

const EXIT_USAGE = 2;
const USAGE = `usage: just evals [SCENARIO...] [--out FOLDER]

Gives a fresh agent one plain request, the thurcast skill and a made-up project, and checks what it reached.
Scenarios: ${Object.keys(SCENARIOS).join(", ")}`;

function refuse(message: string): never {
  console.error(message);
  process.exit(EXIT_USAGE);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string" }, help: { type: "boolean", short: "h", default: false } },
});
if (values.help) {
  console.log(USAGE);
  process.exit();
}
const names = positionals.length ? positionals : Object.keys(SCENARIOS);
const unknown = names.find((name) => !Object.hasOwn(SCENARIOS, name));
if (unknown) refuse(`no scenario ${unknown}\n\n${USAGE}`);
const agent = programOnPath("claude") ?? refuse("the evals need claude, the agent program, on the path");
for (const program of ["bwrap", "unshare", "nsenter", "curl"])
  if (!programOnPath(program)) refuse(`the evals need ${program} on the path`);
if (!PYTHONS.every((python) => existsSync(python))) refuse("run `uv sync --locked` here and in workers/klein first");

const asked = resolve(values.out ?? mkdtempSync(join(tmpdir(), "thurcast-evals-")));
mkdirSync(asked, { recursive: true });
const out = realpathSync(asked);
if (!relative(ROOT, out).startsWith("..")) refuse(`${out} is inside the checkout: the transcripts stay out of it`);
if (names.some((name) => existsSync(join(out, name)))) refuse(`${out} holds an earlier run: name a new folder`);

const code = runInSandbox([process.execPath, join(ROOT, "evals", "inside.ts"), out, agent, ...names], { agent, out });
console.log(`\nreport, transcripts and worlds in ${out}`);
process.exit(code);
