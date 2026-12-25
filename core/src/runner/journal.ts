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

export function readEvents(store: string): RecordedEvent[] {
  if (!existsSync(eventsPath(store))) return [];
  return readFileSync(eventsPath(store), "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        if (!line) return [];
        const event = JSON.parse(line) as RecordedEvent;
        return [{ ...event, type: currentName(event.type) }];
      } catch {
        return [];
      }
    });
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
