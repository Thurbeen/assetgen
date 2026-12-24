import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { programOnPath, PYTHONS, ROOT, runInSandbox } from "./sandbox.ts";
import { type Result, SCENARIOS } from "./scenarios.ts";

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

const isInTheCheckout = (path: string) => !relative(ROOT, path).startsWith("..");
const asked = resolve(values.out ?? mkdtempSync(join(tmpdir(), "thurcast-evals-")));
if (isInTheCheckout(asked)) refuse(`${asked} is inside the checkout: the transcripts stay out of it`);
if (names.some((name) => existsSync(join(asked, name)))) refuse(`${asked} holds an earlier run: name a new folder`);
mkdirSync(asked, { recursive: true });
const out = realpathSync(asked);

async function evaluate(name: string): Promise<Result | undefined> {
  const folder = join(out, name);
  mkdirSync(folder);
  const program = [process.execPath, join(ROOT, "evals", "inside.ts"), folder, agent, name];
  await runInSandbox(program, { agent, out: folder });
  const result = join(folder, "result.json");
  return existsSync(result) ? (JSON.parse(readFileSync(result, "utf8")) as Result) : undefined;
}

const passed = (result: Result | undefined) => result?.checks.every(({ ok }) => ok) ?? false;

const listed = (title: string, lines: string[]) => [
  `  ${title}:${lines.length ? "" : " none"}`,
  ...lines.map((line) => `    ${line.replaceAll("\n", " ")}`),
];

function linesOf(name: string, result: Result | undefined): string[] {
  const title = `${passed(result) ? "pass" : "FAIL"}  ${name}`;
  if (!result) return [title, "  the world broke before the checks: the error is above"];
  const { checks, seen, stumbles } = result;
  const refusals = seen.calls.flatMap(({ command, code, said }) =>
    code === 0 ? [] : [`${command}: exit ${code}: ${said}`],
  );
  const denials = seen.uses.flatMap(({ what, denied }) => (denied ? [`${what}: denied by the eval`] : []));
  return [
    title,
    ...checks.map(({ what, ok }) => `  ${ok ? "ok  " : "FAIL"}  ${what}`),
    ...listed(
      "commands",
      seen.uses.map(({ what }) => what),
    ),
    ...listed("errors", [...refusals, ...denials]),
    ...listed("stumbles", stumbles),
  ];
}

const results = await Promise.all(names.map(evaluate));
const report = names.map((name, index) => linesOf(name, results[index]).join("\n")).join("\n\n");
writeFileSync(join(out, "report.txt"), `${report}\n`);
console.log(`${report}\n\nreport, transcripts and worlds in ${out}`);
process.exit(results.every(passed) ? 0 : 1);
