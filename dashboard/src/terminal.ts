import { spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.ts";
import { ignoreClosedPipe, runFleet } from "./orchestrate.ts";

const FRAME_HEADER_BYTES = 5;
const MAX_FRAME_BYTES = 64 << 20;
const DETACH_GRACE_MS = 2000;

const Down = { snapshot: 0x02, output: 0x03, resized: 0x04, resync: 0x06, state: 0x07, exit: 0x08 } as const;
const Up = { resize: 0x83, detach: 0x84 } as const;

function frame(type: number, payload: string): Buffer {
  const body = Buffer.from(payload);
  const head = Buffer.alloc(FRAME_HEADER_BYTES);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

const screenSize = (value: string | null, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 10 && n <= 500 ? n : fallback;
};

function relay(res: ServerResponse, type: number, payload: Buffer) {
  const event = (name: string, data: string) => res.write(`event: ${name}\ndata: ${data}\n\n`);
  if (type === Down.snapshot || type === Down.resync) event("snapshot", payload.toString("utf8"));
  else if (type === Down.output || type === Down.state) event("output", payload.toString("base64"));
  else if (type === Down.resized) event("resized", payload.toString("utf8"));
  else if (type === Down.exit) event("exit", payload.toString("utf8"));
}

export async function terminal(config: Config, task: string, url: URL, req: IncomingMessage, res: ServerResponse) {
  const fleet = config.fleet as NonNullable<Config["fleet"]>;
  const attach = await runFleet(fleet, ["attach", "--json", task]);
  const argv =
    attach.code === 0 ? (JSON.parse(attach.stdout) as { stream?: { argv?: string[] } }).stream?.argv : undefined;
  if (!argv?.length) {
    res.writeHead(409, { "Content-Type": "text/plain" });
    return res.end("this Task has no session to view");
  }
  const stream = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
  stream.stdin.on("error", ignoreClosedPipe);
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const rows = screenSize(url.searchParams.get("rows"), 40);
  const cols = screenSize(url.searchParams.get("cols"), 120);
  stream.stdin.write(frame(Up.resize, JSON.stringify({ rows, cols })));

  let pending = Buffer.alloc(0);
  stream.stdout.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= FRAME_HEADER_BYTES) {
      const length = pending.readUInt32BE(1);
      if (length > MAX_FRAME_BYTES) return stream.kill();
      if (pending.length < FRAME_HEADER_BYTES + length) break;
      relay(res, pending[0], pending.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length));
      pending = pending.subarray(FRAME_HEADER_BYTES + length);
    }
  });
  stream.on("close", () => res.end());
  stream.on("error", () => res.end());
  req.on("close", () => {
    if (stream.exitCode !== null) return;
    stream.stdin.end(frame(Up.detach, ""));
    setTimeout(() => stream.kill(), DETACH_GRACE_MS).unref();
  });
}
