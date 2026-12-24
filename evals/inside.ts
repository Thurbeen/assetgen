import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askAgent } from "./agent.ts";
import { readTranscript, stumblesOf } from "./report.ts";
import { ROOT } from "./sandbox.ts";
import { type Result, SCENARIOS, type Seen } from "./scenarios.ts";
import { makeWorld } from "./world.ts";

const [dir, agent, name = ""] = process.argv.slice(2);
const scenario = SCENARIOS[name];
if (!dir || !agent || !scenario) throw new Error("usage: inside.ts FOLDER AGENT SCENARIO");

const SKILL_FOLDER = join(ROOT, ".agents", "skills", "thurcast");
const FROM_THE_CHECKOUT = "uv run thurcast";
const ON_THE_PATH = `Where the thurcast skill says \`${FROM_THE_CHECKOUT}\`, type \`thurcast\`: it is on the path.\n\n`;
const preamble = readFileSync(join(SKILL_FOLDER, "SKILL.md"), "utf8").includes(FROM_THE_CHECKOUT) ? ON_THE_PATH : "";

const world = await makeWorld(dir);
await scenario.prepare?.(world);
cpSync(SKILL_FOLDER, join(world.work, ".claude", "skills", "thurcast"), { recursive: true });
const transcript = join(dir, "transcript.jsonl");
await askAgent(agent, preamble + scenario.request, world, transcript);
const calls = world.calls();
const seen: Seen = { ...readTranscript(readFileSync(transcript, "utf8")), calls };
const result: Result = {
  checks: scenario.checks(world, seen),
  stumbles: stumblesOf(calls, seen.uses, seen.reply),
  seen,
};
writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 1));
process.exit();
