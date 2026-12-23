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

export function sharedStream(root: string): string {
  const script = join(root, "shared.mjs");
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const root = process.argv[2];
const at = (name) => root + "/" + name;
const writeWhole = (name, data) => {
  const partial = at(name + "." + process.pid);
  writeFileSync(partial, JSON.stringify(data));
  renameSync(partial, at(name));
};
const session = JSON.parse(readFileSync(at("session.json"), "utf8"));
const frame = (type, payload) => { const body = Buffer.from(payload); const head = Buffer.alloc(5); head.writeUInt8(type, 0); head.writeUInt32BE(body.length, 1); return Buffer.concat([head, body]); };
const say = (type, payload) => process.stdout.write(frame(type, payload));
const row = (n) => ("row " + n + " ").padEnd(session.cols, ".");
const screen = () => Array.from({ length: session.rows }, (_, i) => row(i + 1));
const draw = () => say(3, "\\x1b[H" + screen().map((line) => "\\x1b[2K" + line).join("\\r\\n"));
const resize = (size) => {
  Object.assign(session, size);
  writeWhole("session.json", session);
  say(4, JSON.stringify({ rows: session.rows, cols: session.cols }));
  draw();
};
appendFileSync(at("opened.log"), process.pid + "\\n");
let opened = false;
let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  appendFileSync(at("stdin.bin"), chunk);
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
    const length = pending.readUInt32BE(1);
    const type = pending[0];
    const payload = pending.subarray(5, 5 + length);
    pending = pending.subarray(5 + length);
    if (type !== 0x83) continue;
    if (opened) { resize(JSON.parse(payload.toString())); continue; }
    opened = true;
    say(1, JSON.stringify({ version: 1, capabilities: ["viewers", "resize", "snapshot", "scrollback"] }));
    const history = Array.from({ length: 200 }, (_, i) => "history " + i);
    say(2, JSON.stringify({ cols: session.cols, rows: session.rows, cursor: [0, 0], normal: [...history, ...screen()], alternate: session.alternate ? screen() : null }));
    if (session.alternate) say(7, "\\x1b[?1003h\\x1b[?1006h\\x1b[?1004h");
    say(3, "\\x1b[c\\x1b[>c\\x1b[6n\\x1b[>q\\x1b]11;?\\x07");
  }
});
const other = setInterval(() => {
  if (!existsSync(at("other-client.json"))) return;
  const size = JSON.parse(readFileSync(at("other-client.json"), "utf8"));
  if (size.taken) return;
  if (size.left) say(5, JSON.stringify({ elsewhere: false }));
  writeWhole("other-client.json", { taken: true });
  if (!size.left) resize(size);
}, 30);
process.stdin.on("end", () => { clearInterval(other); process.exit(0); });
`,
  );
  return script;
}
