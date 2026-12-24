import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { homedir } from "node:os";
import { finished } from "node:stream/promises";
import { AGENT_CONFIG, AGENT_HOME } from "./sandbox.ts";
import type { World } from "./world.ts";

const TIME_LIMIT_MS = 10 * 60 * 1000;
const TOOLS = ["Bash", "Read", "Glob", "Grep", "Skill"];
const SKILL = "thurcast";
const ONLY_PRINT = ["echo", "printf"];

export async function askAgent(agent: string, request: string, world: World, transcript: string): Promise<void> {
  const allowed = [
    `Skill(${SKILL})`,
    ...[SKILL, ...ONLY_PRINT].map((program) => `Bash(${program}:*)`),
    `Read(/${world.home}/**)`,
  ];
  const hidden = [`Read(/${AGENT_HOME}/**)`, `Edit(/${AGENT_HOME}/**)`, `Read(/${AGENT_CONFIG})`];
  const child = spawn(
    agent,
    [
      ...["-p", request, "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
      ...["--setting-sources", "project", "--strict-mcp-config", "--permission-mode", "dontAsk"],
      ...["--add-dir", world.home, "--tools", TOOLS.join(","), "--allowedTools", ...allowed],
      ...["--disallowedTools", ...hidden],
    ],
    {
      cwd: world.work,
      env: { HOME: homedir(), PATH: `${world.bin}:/usr/bin`, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
      stdio: ["ignore", "pipe", "inherit"],
      timeout: TIME_LIMIT_MS,
    },
  );
  const file = createWriteStream(transcript);
  child.stdout.pipe(file);
  await finished(file);
}
