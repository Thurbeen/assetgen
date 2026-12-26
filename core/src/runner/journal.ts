import {
  appendFileSync,
  type BigIntStats,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { currentName } from "../compat.ts";
import { PIPELINE } from "./queue.ts";
import type { RunnerEvent } from "./schema.ts";

export type RecordedEvent = RunnerEvent & { at: string };

const WORKER_LOG = "worker.log";
const LOG_TAIL_BYTES = 16384;

const eventsPath = (store: string) => join(store, PIPELINE, "events.jsonl");
const logsDir = (store: string) => join(store, PIPELINE, "logs");
const logPath = (store: string, jobKey: string) => join(logsDir(store), `${jobKey}.log`);

export function recordEvent(store: string, event: RunnerEvent, at = new Date()) {
  appendFileSync(eventsPath(store), `${JSON.stringify({ at: at.toISOString(), ...event })}\n`);
}

function eventsIn(lines: string): RecordedEvent[] {
  return lines.split("\n").flatMap((line) => {
    try {
      if (!line) return [];
      const event = JSON.parse(line) as RecordedEvent;
      return [{ ...event, type: currentName(event.type) }];
    } catch {
      return [];
    }
  });
}

type ReadSoFar = {
  ino: bigint;
  mark: string;
  end: number;
  lastBytes: Buffer;
  events: RecordedEvent[];
  all: RecordedEvent[];
};

const LAST_BYTES = 4096;
const LINE_END = 0x0a;
const readSoFar = new Map<string, ReadSoFar>();

function bytesOf(file: number, from: number, to: number): Buffer {
  const bytes = Buffer.alloc(Math.max(0, to - from));
  let filled = 0;
  while (filled < bytes.length) {
    const count = readSync(file, bytes, filled, bytes.length - filled, from + filled);
    if (count === 0) break;
    filled += count;
  }
  return bytes.subarray(0, filled);
}

const isLongerNow = (file: number, { ino, size }: BigIntStats, { ino: before, end, lastBytes }: ReadSoFar) =>
  ino === before && size > end && bytesOf(file, end - lastBytes.length, end).equals(lastBytes);

export function readEvents(store: string): RecordedEvent[] {
  const path = eventsPath(store);
  if (!existsSync(path)) return [];
  const file = openSync(path, "r");
  try {
    const stats = fstatSync(file, { bigint: true });
    const mark = [stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(" ");
    const known = readSoFar.get(path);
    if (known?.mark === mark) return [...known.all];
    const before = known && isLongerNow(file, stats, known) ? known : undefined;
    const from = before?.end ?? 0;
    const added = bytesOf(file, from, Number(stats.size));
    const whole = added.lastIndexOf(LINE_END) + 1;
    const events = [...(before?.events ?? []), ...eventsIn(added.toString("utf8", 0, whole))];
    const all = [...events, ...eventsIn(added.toString("utf8", whole))];
    const end = from + whole;
    const lastBytes = bytesOf(file, Math.max(0, end - LAST_BYTES), end);
    readSoFar.set(path, { ino: stats.ino, mark, end, lastBytes, events, all });
    return [...all];
  } finally {
    closeSync(file);
  }
}

export function keepWorkerLog(store: string, jobDir: string, jobKey: string) {
  const log = join(jobDir, WORKER_LOG);
  if (!existsSync(log) || statSync(log).size === 0) return;
  mkdirSync(logsDir(store), { recursive: true });
  copyFileSync(log, logPath(store, jobKey));
}

export const forgetWorkerLog = (store: string, jobKey: string) => rmSync(logPath(store, jobKey), { force: true });

export function readLogTail(store: string, jobKey: string): string | undefined {
  const path = logPath(store, jobKey);
  if (!existsSync(path)) return undefined;
  const bytes = readFileSync(path);
  return bytes.subarray(Math.max(0, bytes.length - LOG_TAIL_BYTES)).toString("utf8");
}

export function ranByAnotherBatch(
  events: RecordedEvent[],
  jobKey: string | undefined,
  batch: string,
): string | undefined {
  const start = events.findLast((event) => event.type === "thurcast.stage.running" && event.data.job_key === jobKey);
  const runner = start?.data.batch;
  return typeof runner === "string" && runner !== batch ? runner : undefined;
}
