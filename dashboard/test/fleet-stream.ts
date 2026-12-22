import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function frame(type: number, payload: string | Buffer): Buffer {
  const body = Buffer.from(payload);
  const head = Buffer.alloc(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

export function fakeStream(root: string): string {
  const script = join(root, "stream.mjs");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
const record = process.argv[2];
const frame = (type, payload) => { const body = Buffer.from(payload); const head = Buffer.alloc(5); head.writeUInt8(type, 0); head.writeUInt32BE(body.length, 1); return Buffer.concat([head, body]); };
let sent = false;
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  appendFileSync(record, chunk);
  pending = Buffer.concat([pending, chunk]);
  if (!sent) {
    sent = true;
    process.stdout.write(frame(1, JSON.stringify({ version: 1, capabilities: ["snapshot"] })));
    process.stdout.write(frame(2, JSON.stringify({ cols: 80, rows: 2, cursor: [0, 1], normal: ["agent ready"], alternate: null })));
    process.stdout.write(frame(3, "thinking about lanterns\\r\\n"));
  }
  while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
    const length = pending.readUInt32BE(1);
    const type = pending[0];
    const payload = pending.subarray(5, 5 + length);
    pending = pending.subarray(5 + length);
    if (type === 0x81) process.stdout.write(frame(3, payload));
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  return script;
}

export function parseFrames(bytes: Buffer): { type: number; payload: string }[] {
  const found: { type: number; payload: string }[] = [];
  for (let at = 0; at + 5 <= bytes.length; ) {
    const length = bytes.readUInt32BE(at + 1);
    found.push({ type: bytes[at], payload: bytes.subarray(at + 5, at + 5 + length).toString("utf8") });
    at += 5 + length;
  }
  return found;
}

export function stalledStream(root: string): string {
  const script = join(root, "stalled.mjs");
  writeFileSync(
    script,
    `import { existsSync } from "node:fs";
const go = process.argv[2];
const timer = setInterval(() => {
  if (!existsSync(go)) return;
  clearInterval(timer);
  process.stdin.on("data", () => {});
}, 20);
process.stdin.on("end", () => process.exit(0));
`,
  );
  return script;
}

export function tuiStream(root: string): string {
  const script = join(root, "tui.mjs");
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs";
const record = process.argv[2];
const frame = (type, payload) => { const body = Buffer.from(payload); const head = Buffer.alloc(5); head.writeUInt8(type, 0); head.writeUInt32BE(body.length, 1); return Buffer.concat([head, body]); };
let size = { cols: 132, rows: 40 };
const screen = "\\x1b[?1049h\\x1b[2J\\x1b[H\\x1b[38;5;208m* Welcome to the agent\\x1b[0m\\r\\n\\x1b[48;5;236m\\x1b[32m> \\x1b[0m\\x1b[?25h";
let opened = false;
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  appendFileSync(record, chunk);
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
    const length = pending.readUInt32BE(1);
    const type = pending[0];
    const payload = pending.subarray(5, 5 + length);
    pending = pending.subarray(5 + length);
    if (type === 0x83) {
      const asked = JSON.parse(payload.toString());
      if (asked.rows > 0 && asked.cols > 0) {
        size = { cols: asked.cols, rows: asked.rows };
        process.stdout.write(frame(4, JSON.stringify({ rows: size.rows, cols: size.cols })));
      }
      if (!opened) {
        opened = true;
        process.stdout.write(frame(1, JSON.stringify({ version: 1, capabilities: ["viewers", "resize", "snapshot"] })));
        process.stdout.write(frame(2, JSON.stringify({ cols: size.cols, rows: size.rows, cursor: [0, 0], normal: [""], alternate: [""] })));
        process.stdout.write(frame(3, screen));
        setTimeout(() => process.stdout.write(frame(4, JSON.stringify({ rows: 20, cols: 150 }))), 300);
      }
    }
    if (type === 0x81 || type === 0x82) process.stdout.write(frame(3, payload));
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  return script;
}
