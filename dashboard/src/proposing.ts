import { NAME } from "../../core/src/compat.ts";
import { ProposedRow } from "../../core/src/schema/references.ts";
import { ROUTES, type Scope } from "./api.ts";
import { jsonFile } from "./input.ts";
import { Refused } from "./review.ts";
import { commandIn } from "./scope.ts";

const ROWS = '[{"name":"NAME","kind":"KIND","prompt":"TEXT","entries":["ID"]}]';

function rowsIn(file: string): unknown[] {
  const content = jsonFile(file);
  const rows = Array.isArray(content) ? content : (content as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows) || rows.length === 0)
    throw new Refused(400, `${file} must hold a list of proposed assets: ${ROWS}, or {"rows": the same list}`);
  return rows;
}

function withoutUnknownKeys(rows: unknown[]): { known: unknown[]; ignored: string[] } {
  const ignored = new Set<string>();
  const known = rows.map((row) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return row;
    const isKnown = ([key]: [string, unknown]) => Object.hasOwn(ProposedRow.properties, key);
    for (const field of Object.entries(row)) if (!isKnown(field)) ignored.add(field[0]);
    return Object.fromEntries(Object.entries(row).filter(isKnown));
  });
  return { known, ignored: [...ignored].sort() };
}

export async function proposeRows(scope: Scope, file: string) {
  const { known, ignored } = withoutUnknownKeys(rowsIn(file));
  const warning = ignored.length ? `ignored keys a proposed asset does not have: ${ignored.join(", ")}` : "";
  try {
    const answer = await ROUTES["POST /api/proposals"](scope, { rows: known });
    if (warning) console.error(`${NAME}: ${warning}`);
    return answer;
  } catch (error) {
    if (!warning || !(error instanceof Refused)) throw error;
    throw new Refused(error.status, `${error.message}; ${warning}`, error.details);
  }
}

async function whyNothingIsProposed(scope: Scope): Promise<string> {
  const { entries } = await ROUTES["GET /api/references"](scope);
  if (entries.length === 0)
    return `no idea yet: ${commandIn(scope, "idea add FILE --title TEXT")}, or --title and --note with no file, adds a draft`;
  if (entries.some(({ state }) => state === "ready")) return "every ready idea already has a row or a linked asset";
  const drafts = entries.length === 1 ? "1 draft waits" : `${entries.length} drafts wait`;
  return `no idea is ready: ${drafts}; a person marks an idea ready on the Ideas page, then run this again`;
}

export async function proposeReady(scope: Scope) {
  const { added } = await ROUTES["POST /api/proposals"](scope, {});
  return added.length ? { added } : { added, reason: await whyNothingIsProposed(scope) };
}
