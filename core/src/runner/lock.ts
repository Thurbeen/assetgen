import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { connect, createServer } from "node:net";
import { NAME } from "../compat.ts";
import { setTimeout as sleep } from "node:timers/promises";

export type Lock = { release: () => Promise<void> };

export type Held = { heldBy: string };

// Linux abstract socket: the kernel frees the name when the process that bound it dies, so a killed runner leaves no stale lock.
const address = (name: string) => `\0${name}`;

const HOLDER_ANSWER_MS = 5000;
const UNIX_SOCKETS = "/proc/net/unix";

export const GPU_LOCK_NAME = `${NAME}-gpu`;

export const runnerLockName = (store: string) =>
  `${NAME}-runner-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

export function isHeld(name: string): boolean {
  try {
    return readFileSync(UNIX_SOCKETS, "utf8")
      .split("\n")
      .some((line) => line.endsWith(` @${name}`));
  } catch {
    return false;
  }
}

function holderOf(name: string): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const socket = connect(address(name));
    socket.setTimeout(HOLDER_ANSWER_MS, () => socket.destroy());
    socket.on("data", (chunk) => (text += chunk));
    socket.on("close", () => resolve(text || "another process"));
    socket.on("error", () => resolve("another process"));
  });
}

export function tryLock(name: string, holder: string): Promise<Lock | Held> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.on("error", () => socket.destroy()).end(holder));
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") return reject(error);
      holderOf(name).then((heldBy) => resolve({ heldBy }));
    });
    server.listen(address(name), () => {
      server.unref();
      resolve({ release: () => new Promise((released) => server.close(() => released())) });
    });
  });
}

const WAIT_BETWEEN_TRIES_MS = 25;

export async function lock(name: string, holder: string): Promise<Lock> {
  for (;;) {
    const attempt = await tryLock(name, holder);
    if ("release" in attempt) return attempt;
    await sleep(WAIT_BETWEEN_TRIES_MS);
  }
}
