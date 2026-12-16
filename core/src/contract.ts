import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

export type Problem = { field: string; message: string };

export class ContractError extends Error {
  readonly source: string;
  readonly problems: Problem[];

  constructor(source: string, problems: Problem[]) {
    super(`${source}: ${problems.map((p) => `${p.field} ${p.message}`).join("; ")}`);
    this.name = "ContractError";
    this.source = source;
    this.problems = problems;
  }

  get fields(): string[] {
    return this.problems.map((p) => p.field);
  }
}

export const WHOLE_DOCUMENT = "(document)";

const pointerSegment = (name: string) => name.replaceAll("~", "~0").replaceAll("/", "~1");

type ValidationError = { keyword: string; instancePath: string; message: string; params: object };

const names = (params: object, key: string): string[] => {
  const value: unknown = (params as Record<string, unknown>)[key];
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
};

function problemsOf(error: ValidationError): Problem[] {
  const child = (name: string) => `${error.instancePath}/${pointerSegment(name)}`;
  if (error.keyword === "required")
    return names(error.params, "requiredProperties").map((n) => ({ field: child(n), message: "is missing" }));
  if (error.keyword === "additionalProperties")
    return names(error.params, "additionalProperties").map((n) => ({
      field: child(n),
      message: "is not a field of the contract",
    }));
  if (error.keyword === "boolean") return [];
  return [{ field: error.instancePath || WHOLE_DOCUMENT, message: error.message }];
}

function onePerField(problems: Problem[]): Problem[] {
  const byField = new Map<string, Problem>();
  for (const problem of problems) if (!byField.has(problem.field)) byField.set(problem.field, problem);
  return [...byField.values()];
}

export function parse<Schema extends TSchema>(schema: Schema, value: unknown, source: string): Static<Schema> {
  if (Value.Check(schema, value)) return value;
  throw new ContractError(source, onePerField(Value.Errors(schema, value).flatMap(problemsOf)));
}
