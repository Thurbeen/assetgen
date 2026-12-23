import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.ts";
import { ignoreClosedPipe, runFleet } from "./orchestrate.ts";
import { Refused } from "./review.ts";

const FRAME_HEADER_BYTES = 5;
const MAX_FRAME_BYTES = 64 << 20;
const DETACH_GRACE_MS = 2000;
const MAX_OPEN_TERMINALS = 4;
const HEARTBEAT_MS = 15_000;

let open = 0;
const children = new Set<ReturnType<typeof spawn>>();
const streams = new Map<string, { child: ReturnType<typeof spawn>; who: string; typing: boolean }>();
const MAX_QUEUED_BYTES = 1 << 20;

let stopping = false;

export function stopTerminals() {
  stopping = true;
  for (const child of children) {
    child.stdin?.end(frame(Up.detach, ""));
    child.kill();
  }
}

const Down = {
  snapshot: 0x02,
  output: 0x03,
  resized: 0x04,
  elsewhere: 0x05,
  resync: 0x06,
  state: 0x07,
  exit: 0x08,
} as const;
const Up = { input: 0x81, paste: 0x82, resize: 0x83, detach: 0x84 } as const;

function frame(type: number, payload: string | Buffer): Buffer {
  const body = Buffer.from(payload);
  const head = Buffer.alloc(FRAME_HEADER_BYTES);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

const FIRST_SCREEN_AT_THE_SESSION_SIZE = JSON.stringify({ rows: 0, cols: 0 });

function relay(res: ServerResponse, type: number, payload: Buffer): boolean {
  const event = (name: string, data: string) => res.write(`event: ${name}\ndata: ${data}\n\n`);
  if (type === Down.snapshot || type === Down.resync) return event("snapshot", payload.toString("utf8"));
  if (type === Down.output || type === Down.state) return event("output", payload.toString("base64"));
  if (type === Down.resized) return event("resized", payload.toString("utf8"));
  if (type === Down.elsewhere) return event("elsewhere", payload.toString("utf8"));
  if (type === Down.exit) return event("exit", payload.toString("utf8"));
  return true;
}

const validSize = (value: unknown) => Number.isInteger(value) && (value as number) >= 10 && (value as number) <= 500;

export async function terminalInput(body: unknown, who: string) {
  const { id, input, paste, resize } = (body ?? {}) as {
    id?: unknown;
    input?: unknown;
    paste?: unknown;
    resize?: { rows?: unknown; cols?: unknown };
  };
  const opened = typeof id === "string" ? streams.get(id) : undefined;
  if (!opened) throw new Refused(404, "no such terminal");
  if (opened.who !== who) throw new Refused(403, "this terminal belongs to another caller");
  const { child, typing } = opened;
  const frames: Buffer[] = [];
  if (typeof input === "string" && input) frames.push(frame(Up.input, input));
  if (typeof paste === "string" && paste) frames.push(frame(Up.paste, paste));
  if (resize !== undefined) {
    if (!validSize(resize?.rows) || !validSize(resize?.cols)) throw new Refused(400, "rows and cols are 10 to 500");
    frames.push(frame(Up.resize, JSON.stringify({ rows: resize.rows, cols: resize.cols })));
  }
  if (!frames.length) throw new Refused(400, "send input, paste or resize");
  if (!typing) throw new Refused(403, "this terminal is read-only for you");
  if ((child.stdin?.writableLength ?? 0) > MAX_QUEUED_BYTES) throw new Refused(429, "the session is not reading yet");
  child.stdin?.write(Buffer.concat(frames));
  return { ok: true };
}

export async function terminal(
  config: Config,
  task: string,
  who: string,
  typing: boolean,
  req: IncomingMessage,
  res: ServerResponse,
) {
  if (open >= MAX_OPEN_TERMINALS) {
    res.writeHead(429, { "Content-Type": "text/plain" });
    return res.end("too many terminals open");
  }
  open++;
  const id = randomBytes(16).toString("hex");
  let viewerLeft = false;
  let stream: ReturnType<typeof spawn> | undefined;
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    open--;
  };
  const viewerGone = () => {
    viewerLeft = true;
    streams.delete(id);
    if (!stream || stream.exitCode !== null) return release();
    stream.stdin?.end(frame(Up.detach, ""));
    setTimeout(() => stream?.kill(), DETACH_GRACE_MS).unref();
  };
  if (req.destroyed || res.destroyed) return viewerGone();
  res.on("close", viewerGone);
  const fleet = config.fleet as NonNullable<Config["fleet"]>;
  const attach = await runFleet(fleet, ["attach", "--json", task]);
  const argv =
    attach.code === 0 ? (JSON.parse(attach.stdout) as { stream?: { argv?: string[] } }).stream?.argv : undefined;
  if (viewerLeft || res.writableEnded) return release();
  if (!argv?.length) {
    release();
    res.writeHead(409, { "Content-Type": "text/plain" });
    return res.end("this Task has no session to view");
  }
  const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
  stream = child;
  children.add(child);
  streams.set(id, { child, who, typing });
  child.on("exit", () => {
    children.delete(child);
    streams.delete(id);
  });
  child.stdin.on("error", ignoreClosedPipe);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.write(`event: ready\ndata: ${JSON.stringify({ id, typing, app: who === "app" })}\n\n`);
  child.stdin.write(frame(Up.resize, FIRST_SCREEN_AT_THE_SESSION_SIZE));

  const heartbeat = setInterval(() => res.write(": beat\n\n"), HEARTBEAT_MS);
  const ended = () => {
    clearInterval(heartbeat);
    release();
    if (!stopping && !res.writableEnded) relay(res, Down.exit, Buffer.from("{}"));
    res.end();
  };
  let pending = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    let flowing = true;
    while (pending.length >= FRAME_HEADER_BYTES) {
      const length = pending.readUInt32BE(1);
      if (length > MAX_FRAME_BYTES) return child.kill();
      if (pending.length < FRAME_HEADER_BYTES + length) break;
      flowing = relay(res, pending[0], pending.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length)) && flowing;
      pending = pending.subarray(FRAME_HEADER_BYTES + length);
    }
    if (!flowing) {
      child.stdout.pause();
      res.once("drain", () => child.stdout.resume());
    }
  });
  child.on("close", ended);
  child.on("error", ended);
}
