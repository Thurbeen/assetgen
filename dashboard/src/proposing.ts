import { ROUTES, type Scope } from "./api.ts";
import { jsonFile } from "./input.ts";
import { Refused } from "./review.ts";
import { commandIn } from "./scope.ts";

const ROWS = '[{"name":"NAME","kind":"KIND","prompt":"TEXT","entries":["ID"]}]';

export function rowsIn(file: string): unknown[] {
  const content = jsonFile(file);
  const rows = Array.isArray(content) ? content : (content as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows) || rows.length === 0)
    throw new Refused(400, `${file} must hold a list of proposed assets: ${ROWS}, or {"rows": the same list}`);
  return rows;
}

async function whyNothingIsProposed(scope: Scope): Promise<string> {
  const { entries } = await ROUTES["GET /api/references"](scope);
  if (entries.length === 0)
    return `no idea yet: ${commandIn(scope, "reference add FILE --title TEXT")}, or --title and --note with no file, adds a draft`;
  if (entries.some(({ state }) => state === "ready")) return "every ready idea already has a row";
  const drafts = entries.length === 1 ? "1 draft waits" : `${entries.length} drafts wait`;
  return `no idea is ready: ${drafts}; a person marks an idea ready on the Ideas page, then run this again`;
}

export async function proposeReady(scope: Scope) {
  const { added } = await ROUTES["POST /api/proposals"](scope, {});
  return added.length ? { added } : { added, reason: await whyNothingIsProposed(scope) };
}
