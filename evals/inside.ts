import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askAgent } from "./agent.ts";
import { readTranscript, stumblesOf } from "./report.ts";
import { ROOT } from "./sandbox.ts";
import { type Check, SCENARIOS, type Seen } from "./scenarios.ts";
import { makeWorld } from "./world.ts";

const [out, agent, ...asked] = process.argv.slice(2);
if (!out || !agent) throw new Error("usage: inside.ts OUT AGENT SCENARIO...");
const SKILL_FOLDER = join(ROOT, ".agents", "skills", "thurcast");
const FROM_THE_CHECKOUT = "uv run thurcast";
const ON_THE_PATH = `Where the thurcast skill says \`${FROM_THE_CHECKOUT}\`, type \`thurcast\`: it is on the path.\n\n`;
const preamble = readFileSync(join(SKILL_FOLDER, "SKILL.md"), "utf8").includes(FROM_THE_CHECKOUT) ? ON_THE_PATH : "";

type Result = { name: string; checks: Check[]; seen: Seen; stumbles: string[] } | { name: string; broken: string };

async function evaluate(name: string): Promise<Result> {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`no scenario ${name}`);
  const dir = join(out as string, name);
  const world = await makeWorld(dir);
  await scenario.prepare?.(world);
  cpSync(SKILL_FOLDER, join(world.work, ".claude", "skills", "thurcast"), { recursive: true });
  const transcript = join(dir, "transcript.jsonl");
  await askAgent(agent as string, preamble + scenario.request, world, transcript);
  const calls = world.calls();
  const seen: Seen = { ...readTranscript(readFileSync(transcript, "utf8")), calls };
  return { name, seen, checks: scenario.checks(world, seen), stumbles: stumblesOf(calls, seen.uses, seen.reply) };
}

const passed = (result: Result) => "checks" in result && result.checks.every(({ ok }) => ok);

const listed = (title: string, lines: string[]) => [
  `  ${title}:${lines.length ? "" : " none"}`,
  ...lines.map((line) => `    ${line}`),
];

function linesOf(result: Result): string[] {
  const title = `${passed(result) ? "pass" : "FAIL"}  ${result.name}`;
  if ("broken" in result) return [title, `  the world broke: ${result.broken}`];
  const { checks, seen, stumbles } = result;
  return [
    title,
    ...checks.map(({ what, ok }) => `  ${ok ? "ok  " : "FAIL"}  ${what}`),
    ...listed(
      "commands",
      seen.uses.map(({ what }) => what.replaceAll("\n", " ")),
    ),
    ...listed(
      "errors",
      seen.calls.flatMap(({ command, code, said }) => (code === 0 ? [] : [`${command}: exit ${code}: ${said}`])),
    ),
    ...listed("stumbles", stumbles),
  ];
}

const results = await Promise.all(
  asked.map((name) => evaluate(name).catch((error: Error): Result => ({ name, broken: error.stack ?? error.message }))),
);
const report = results.map((result) => linesOf(result).join("\n")).join("\n\n");
console.log(report);
writeFileSync(join(out, "report.txt"), `${report}\n`);
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 1));
process.exit(results.every(passed) ? 0 : 1);
