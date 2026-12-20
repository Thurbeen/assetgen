import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");
const LISTENING = /dashboard on http:\/\/[^:]+:(\d+)\//;
const START_TIMEOUT_MS = 20_000;

export type RunningDashboard = { server: ChildProcess; port: number; base: string; output: string[] };

export type DashboardOptions = { env?: NodeJS.ProcessEnv; stdin?: "pipe" | "ignore" };

export function startDashboard(args: string[] = [], options: DashboardOptions = {}): Promise<RunningDashboard> {
  const stdio: StdioOptions = [options.stdin ?? "ignore", "pipe", "pipe"];
  const server = spawn(process.execPath, [SERVER, "--host", "127.0.0.1", "--port", "0", ...args], {
    stdio,
    env: options.env ?? process.env,
  });
  const output: string[] = [];
  const echo = process.env.DASHBOARD_TEST_LOG ? (chunk: string) => process.stderr.write(chunk) : () => {};
  server.stderr?.on("data", (chunk) => {
    output.push(String(chunk));
    echo(String(chunk));
  });
  return new Promise((resolve, reject) => {
    const fail = (reason: string) => {
      clearTimeout(timer);
      server.kill();
      reject(new Error(`${reason}\n${output.join("")}`));
    };
    const timer = setTimeout(() => fail("the dashboard did not start"), START_TIMEOUT_MS);
    server.once("exit", (code, signal) => fail(`the dashboard exited (${signal ?? code}) before listening`));
    server.once("error", (error) => fail(`the dashboard could not start: ${error.message}`));
    server.stdout?.on("data", (chunk) => {
      output.push(String(chunk));
      echo(String(chunk));
      const listening = LISTENING.exec(output.join(""));
      if (!listening) return;
      clearTimeout(timer);
      server.removeAllListeners("exit");
      server.removeAllListeners("error");
      const port = Number(listening[1]);
      resolve({ server, port, base: `http://127.0.0.1:${port}`, output });
    });
  });
}
