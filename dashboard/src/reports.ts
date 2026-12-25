import { Worker } from "node:worker_threads";
import type { Scope } from "./api.ts";
import type { Config } from "./config.ts";
import type { ReportName } from "./report-answers.ts";
import { Refused } from "./review.ts";
import { tagOf } from "./tag.ts";

export type ReportQuestion = {
  id: number;
  name: ReportName;
  scope: Scope;
  device?: unknown;
  writes: number;
  query: string;
  known: string[];
};
export type ReportAnswer = { id: number } & (
  | { body: string | Uint8Array; tag: string }
  | { unchanged: string }
  | { refused: { status: number; message: string; details: Record<string, unknown> } }
  | { error: unknown }
);
export type Told = { body?: string | Buffer; tag: string };
type Asked = { resolve: (told: Told) => void; reject: (reason: unknown) => void };
type Reporter = { worker: Worker; asked: Map<number, Asked> };

const reporters = new Map<string, Reporter>();
const writesTo = new Map<string, number>();
let questions = 0;

function settle({ asked }: Reporter, answer: ReportAnswer) {
  const { resolve, reject } = asked.get(answer.id) as Asked;
  asked.delete(answer.id);
  if ("body" in answer)
    resolve({ tag: answer.tag, body: typeof answer.body === "string" ? answer.body : Buffer.from(answer.body) });
  else if ("unchanged" in answer) resolve({ tag: answer.unchanged });
  else if ("refused" in answer)
    reject(new Refused(answer.refused.status, answer.refused.message, answer.refused.details));
  else reject(answer.error);
}

const reporterOf = ({ id, store }: Config) => `${id} ${store}`;

function startReporter(name: string): Reporter {
  const worker = new Worker(new URL("./report-worker.ts", import.meta.url));
  const reporter: Reporter = { worker, asked: new Map() };
  const stopped = (reason: unknown) => {
    if (reporters.get(name) === reporter) reporters.delete(name);
    for (const { reject } of reporter.asked.values()) reject(reason);
    reporter.asked.clear();
  };
  worker.on("message", (answer: ReportAnswer) => settle(reporter, answer));
  worker.on("error", stopped);
  worker.on("exit", (code) => stopped(new Error(`the report thread stopped (${code})`)));
  worker.unref();
  reporters.set(name, reporter);
  return reporter;
}

export const storeWritten = ({ store }: Config) => writesTo.set(store, (writesTo.get(store) ?? 0) + 1);

type Asking = { known?: string[]; device?: unknown; query?: string };

export function askReport(
  name: ReportName,
  scope: Scope,
  { known = [], device, query = "" }: Asking = {},
): Promise<Told> {
  const { store } = scope.config;
  const { worker, asked } = reporters.get(reporterOf(scope.config)) ?? startReporter(reporterOf(scope.config));
  const id = ++questions;
  return new Promise((resolve, reject) => {
    worker.postMessage({
      id,
      name,
      scope: { ...scope, env: { ...scope.env } },
      device,
      known,
      query,
      writes: writesTo.get(store) ?? 0,
    } satisfies ReportQuestion);
    asked.set(id, { resolve, reject });
  });
}

export const askText = async (name: ReportName, scope: Scope, device?: unknown) =>
  String((await askReport(name, scope, { device })).body);

export async function startOfEveryProject({ dashboard, env }: Scope, known: string[]): Promise<Told> {
  const projects = await Promise.all(
    dashboard.projects.map((config) => askText("start of one project", { dashboard, config, env })),
  );
  const body = `{"title":${JSON.stringify(dashboard.title)},"projects":[${projects.join(",")}]}`;
  const tag = tagOf(body);
  return known.includes(tag) ? { tag } : { tag, body };
}
