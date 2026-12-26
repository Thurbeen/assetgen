import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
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

type ReadSoFar = { wholeLines: Buffer; events: RecordedEvent[] };

const LINE_END = 0x0a;
const readSoFar = new Map<string, ReadSoFar>();

const startsWith = (bytes: Buffer, start: Buffer) => bytes.subarray(0, start.length).equals(start);

export function readEvents(store: string): RecordedEvent[] {
  const path = eventsPath(store);
  if (!existsSync(path)) return [];
  const bytes = readFileSync(path);
  const known = readSoFar.get(path);
  const before = known && startsWith(bytes, known.wholeLines) ? known : undefined;
  const from = before?.wholeLines.length ?? 0;
  const end = bytes.lastIndexOf(LINE_END) + 1;
  const events = [...(before?.events ?? []), ...eventsIn(bytes.toString("utf8", from, end))];
  readSoFar.set(path, { wholeLines: bytes.subarray(0, end), events });
  return [...events, ...eventsIn(bytes.toString("utf8", end))];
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
