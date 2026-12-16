import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Finding, type Findings, parseFindings } from "../documents.ts";
import { readJson } from "../store.ts";
import { writeJsonAtomic } from "./files.ts";
import { PIPELINE } from "./queue.ts";

export const findingsPath = (store: string) => join(store, PIPELINE, "findings.json");

export function readFindings(store: string): Findings {
  const path = findingsPath(store);
  return existsSync(path) ? parseFindings(readJson(path), path) : { version: 2, findings: [] };
}

export function openFinding(store: string, about: Omit<Finding, "status" | "at">) {
  const document = readFindings(store);
  const known = document.findings.find((finding) => finding.id === about.id);
  const finding: Finding = { ...about, status: known?.status ?? "open", at: known?.at ?? new Date().toISOString() };
  const path = findingsPath(store);
  writeJsonAtomic(
    path,
    parseFindings(
      { ...document, findings: [...document.findings.filter((other) => other.id !== about.id), finding] },
      path,
    ),
  );
}
