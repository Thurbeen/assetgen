import { createHash } from "node:crypto";

export type JobIdentity = {
  stage: string;
  asset: string;
  inputs: Record<string, string>;
  params: Record<string, unknown>;
  tool: { name: string; version: string };
  image: string | null;
};

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const fields = Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${fields.map(([name, field]) => `${JSON.stringify(name)}:${canonicalJson(field)}`).join(",")}}`;
}

export function jobKey({ stage, asset, inputs, params, tool, image }: JobIdentity): string {
  const hashed = { stage, asset, inputs, params, tool: { name: tool.name, version: tool.version }, image };
  return createHash("sha256").update(canonicalJson(hashed)).digest("hex");
}
