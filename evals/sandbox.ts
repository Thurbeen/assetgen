import { spawn } from "node:child_process";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const PYTHONS = [join(ROOT, ".venv"), join(ROOT, "workers", "klein", ".venv")].map((venv) =>
  join(venv, "bin", "python"),
);
const SYSTEM = ["/usr", "/etc", "/opt", "/run/systemd/resolve"];
const LINKS = ["/bin", "/sbin", "/lib", "/lib64"];
export const AGENT_HOME = join(homedir(), ".claude");
export const AGENT_CONFIG = `${AGENT_HOME}.json`;

export function programOnPath(name: string): string | undefined {
  const found = (process.env.PATH ?? "").split(delimiter).find((folder) => existsSync(join(folder, name)));
  return found && realpathSync(join(found, name));
}

const binding = (kind: string, path: string) => [kind, path, path];

export function runInSandbox(program: string[], { agent, out }: { agent: string; out: string }): Promise<number> {
  const readable = [process.execPath, agent, ...PYTHONS.map((python) => dirname(dirname(readlinkSync(python))))];
  const child = spawn(
    "bwrap",
    [
      ...["--die-with-parent", "--unshare-pid", "--proc", "/proc", "--dev", "/dev"],
      ...SYSTEM.flatMap((path) => binding("--ro-bind-try", path)),
      ...LINKS.filter((path) => existsSync(path)).flatMap((path) => ["--symlink", readlinkSync(path), path]),
      ...["--tmpfs", "/tmp", "--tmpfs", homedir()],
      ...readable.flatMap((path) => binding("--ro-bind", path)),
      ...binding("--bind", AGENT_HOME),
      ...binding("--ro-bind-try", AGENT_CONFIG),
      ...binding("--ro-bind", ROOT),
      ...binding("--bind", out),
      ...["--chdir", ROOT, "--clearenv", "--setenv", "HOME", homedir(), "--setenv", "PATH", "/usr/bin"],
      ...program,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  return new Promise((ended, failed) => {
    child.once("error", failed);
    child.once("close", (code) => ended(code ?? 1));
  });
}
