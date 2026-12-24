import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Check, type Outcome, SCENARIOS } from "./scenarios.ts";
import { makeWorld } from "./world.ts";

const USAGE = `usage: node evals/run.ts [SCENARIO...] [--model MODEL] [--skills FOLDER] [--out FOLDER]

Gives a fresh agent one plain request, the skills and a made-up project with a fake provider, and checks what it reached.
Scenarios: ${Object.keys(SCENARIOS).join(", ")}`;
const TIME_LIMIT_MS = 10 * 60 * 1000;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    model: { type: "string", default: "sonnet" },
    skills: { type: "string", default: join(import.meta.dirname, "..", ".agents", "skills") },
    out: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});
const asked = positionals.length ? positionals : Object.keys(SCENARIOS);
if (values.help || asked.some((name) => !Object.hasOwn(SCENARIOS, name))) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 2);
}
const out = resolve(values.out ?? mkdtempSync(join(tmpdir(), "thurcast-evals-")));
mkdirSync(out, { recursive: true });

type Block = { type: string; text?: string; name?: string; input?: { command?: string; skill?: string } };
type Line = { type: string; result?: string; num_turns?: number; message?: { content: Block[] } };

function askAgent(request: string, folder: string, bin: string, transcript: string): Promise<Outcome> {
  const tools = ["Skill", "Bash(thurcast:*)", "Bash(thurcast-core:*)", "Read(./**)", "Write(./**)", "Edit(./**)"];
  const agent = spawn(
    "claude",
    [
      ...["-p", request, "--model", values.model as string, "--output-format", "stream-json", "--verbose"],
      ...["--setting-sources", "project", "--strict-mcp-config", "--allowedTools", ...tools],
    ],
    {
      cwd: folder,
      env: { HOME: homedir(), PATH: [bin, process.env.PATH].join(delimiter) },
      stdio: ["ignore", "pipe", "inherit"],
      timeout: TIME_LIMIT_MS,
    },
  );
  let said = "";
  agent.stdout.on("data", (chunk) => (said += chunk));
  return new Promise((done) =>
    agent.on("close", () => {
      writeFileSync(transcript, said);
      const lines = said.split("\n").flatMap((line) => (line.startsWith("{") ? [JSON.parse(line) as Line] : []));
      const used = lines.flatMap((line) => (line.type === "assistant" ? (line.message?.content ?? []) : []));
      done({
        reply: lines.findLast((line) => line.type === "result")?.result ?? "",
        commands: used.flatMap(({ input }) => input?.command ?? (input?.skill ? [`skill ${input.skill}`] : [])),
      });
    }),
  );
}

async function evaluate(name: string): Promise<{ name: string; checks: Check[]; outcome: Outcome }> {
  const scenario = SCENARIOS[name] as (typeof SCENARIOS)[string];
  const world = await makeWorld(join(out, name), scenario.world);
  try {
    scenario.prepare?.(world);
    const folder = join(world.dir, "work");
    cpSync(values.skills as string, join(folder, ".claude", "skills"), { recursive: true });
    const outcome = await askAgent(scenario.request, folder, join(world.dir, "bin"), join(world.dir, "transcript.jsonl"));
    return { name, checks: scenario.checks(world, outcome), outcome };
  } finally {
    world.stop();
  }
}

const results = await Promise.all(asked.map(evaluate));
for (const { name, checks, outcome } of results) {
  console.log(`\n${checks.every(({ ok }) => ok) ? "pass" : "FAIL"}  ${name}  (${outcome.commands.length} commands)`);
  for (const { what, ok } of checks) console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}`);
}
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 1));
console.log(`\ntranscripts and results in ${out}`);
process.exit(results.every(({ checks }) => checks.every(({ ok }) => ok)) ? 0 : 1);
