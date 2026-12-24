import { spawnSync } from "node:child_process";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const PYTHONS = [join(ROOT, ".venv"), join(ROOT, "workers", "klein", ".venv")].map((venv) =>
  join(venv, "bin", "python"),
);
const SYSTEM = ["/usr", "/etc", "/opt", "/run/systemd/resolve"];
const LINKS = { "/bin": "usr/bin", "/sbin": "usr/bin", "/lib": "usr/lib", "/lib64": "usr/lib" };

export function programOnPath(name: string): string | undefined {
  const found = (process.env.PATH ?? "").split(delimiter).find((folder) => existsSync(join(folder, name)));
  return found && realpathSync(join(found, name));
}

const binding = (kind: string, path: string) => [kind, path, path];

export function runInSandbox(program: string[], { agent, out }: { agent: string; out: string }): number {
  const agentHome = join(homedir(), ".claude");
  const readable = [process.execPath, agent, ...PYTHONS.map((python) => dirname(dirname(readlinkSync(python))))];
  const done = spawnSync(
    "bwrap",
    [
      ...["--die-with-parent", "--unshare-pid", "--proc", "/proc", "--dev", "/dev"],
      ...SYSTEM.flatMap((path) => binding("--ro-bind-try", path)),
      ...Object.entries(LINKS).flatMap(([path, target]) => ["--symlink", target, path]),
      ...["--tmpfs", "/tmp", "--tmpfs", homedir()],
      ...readable.flatMap((path) => binding("--ro-bind", path)),
      ...binding("--bind", agentHome),
      ...binding("--ro-bind-try", `${agentHome}.json`),
      ...binding("--ro-bind", ROOT),
      ...binding("--bind", out),
      ...["--chdir", ROOT, "--clearenv", "--setenv", "HOME", homedir(), "--setenv", "PATH", "/usr/bin"],
      ...program,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  if (done.error) throw done.error;
  return done.status ?? 1;
}
