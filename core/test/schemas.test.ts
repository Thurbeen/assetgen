import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { jsonSchemas } from "../src/documents.ts";

const DIR = join(import.meta.dirname, "..", "schemas");

test("the committed JSON Schema files are the schemas the code validates with", () => {
  const generated = jsonSchemas();
  assert.deepEqual(
    readdirSync(DIR).sort(),
    Object.keys(generated)
      .map((name) => `${name}.schema.json`)
      .sort(),
  );
  for (const [name, schema] of Object.entries(generated)) {
    assert.deepEqual(
      JSON.parse(readFileSync(join(DIR, `${name}.schema.json`), "utf8")),
      schema,
      `${name}: run npm run schemas`,
    );
  }
});

test("every document of the contract has a schema with an id and a title", () => {
  const generated = jsonSchemas();
  assert.deepEqual(Object.keys(generated).sort(), [
    "adapters",
    "approvals",
    "attached",
    "batch",
    "batch-manifest",
    "common",
    "coverage",
    "current",
    "dense-params",
    "direction",
    "event",
    "findings",
    "go-on",
    "job",
    "job-result",
    "klein-params",
    "manifest",
    "manifest-v1",
    "palette-proposals",
    "pipeline-carried-over",
    "pipeline-versions",
    "project",
    "proposals",
    "queue-entry",
    "references",
    "regenerate-requests",
    "rental-batch",
    "rental-instance",
    "review-notes",
    "reviews",
    "settings",
    "store",
  ]);
  for (const [name, schema] of Object.entries(generated)) {
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(schema.$id, `https://thurcast.invalid/schemas/${name}.schema.json`);
    assert.equal(typeof schema.title, "string");
  }
});
