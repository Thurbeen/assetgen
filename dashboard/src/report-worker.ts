import { parentPort } from "node:worker_threads";
import { useBulkRoot } from "../../core/src/bulk.ts";
import { answerReport, keptFor } from "./report-answers.ts";
import type { ReportAnswer, ReportQuestion } from "./reports.ts";
import { Refused } from "./review.ts";
import { signatureOf } from "./store-signature.ts";

const waiting: ReportQuestion[] = [];

function answered({ id, name, scope, device, query, writes, known }: ReportQuestion, files: string): ReportAnswer {
  const { body, tag } = answerReport(keptFor(scope, writes, files), name, scope, { device, query });
  return known.includes(tag) ? { id, unchanged: tag } : { id, body, tag };
}

function refusalOf(id: number, error: unknown): ReportAnswer {
  if (!(error instanceof Refused)) return { id, error };
  return { id, refused: { status: error.status, message: error.message, details: error.details } };
}

function answerAllWaiting() {
  const signatures = new Map<string, string>();
  for (const question of waiting.splice(0)) {
    const { config } = question.scope;
    const folders = JSON.stringify(config);
    try {
      useBulkRoot(config.store, config.bulk);
      const files = signatures.get(folders) ?? signatureOf(config);
      signatures.set(folders, files);
      parentPort?.postMessage(answered(question, files));
    } catch (error) {
      parentPort?.postMessage(refusalOf(question.id, error));
    }
  }
}

parentPort?.on("message", (question: ReportQuestion) => {
  if (waiting.push(question) === 1) setImmediate(answerAllWaiting);
});
