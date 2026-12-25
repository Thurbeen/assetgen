import assert from "node:assert/strict";
import { test } from "node:test";
import { changedSettings, fieldsOf, settingFields } from "../web/regenerate-fields.ts";
import type { PlannedAsset } from "../web/regenerate-plan.ts";

const planned = (asset: string, settings: Record<string, unknown>): PlannedAsset => ({
  asset,
  version: 2,
  from_version: 1,
  steps: [{ step: "picture", label: "Picture", does: "runs", changes: [], settings }],
});

test("a changed setting keeps the type it was recorded with, wherever it is", () => {
  const fields = fieldsOf([
    planned("lantern", {
      prompt: "7",
      seed: 1,
      flat: false,
      sizes: [1, 2],
      views: { draws: [{ prompt: "front" }] },
      copies: { "front.png": "a" },
    }),
  ]);
  const edits = {
    "picture.prompt": "8",
    "picture.seed": "2",
    "picture.flat": "true",
    "picture.sizes": "[3]",
    "picture.views.draws.0.prompt": "side",
    "picture.copies": '{"front.png":"b"}',
  };
  assert.deepEqual(changedSettings(fields, edits).settings, {
    picture: {
      prompt: "8",
      seed: 2,
      flat: true,
      sizes: [3],
      "views.draws.0.prompt": "side",
      copies: { "front.png": "b" },
    },
  });
  assert.deepEqual(changedSettings(fields, { "picture.seed": "1" }).settings, {});
  assert.match(changedSettings(fields, { "picture.seed": "" }).problem ?? "", /seed of Picture must be a number/);
});

test("a value that differs between assets is named and sent only when it is typed", () => {
  const fields = fieldsOf([planned("lantern", { seed: 1, only: 1 }), planned("anvil", { seed: 4 })]);
  assert.deepEqual(
    fields.map(({ key }) => key),
    ["seed"],
  );
  assert.match(settingFields(fields, {}), /placeholder="lantern: 1, anvil: 4"[^>]*value=""/);
  assert.deepEqual(changedSettings(fields, {}).settings, {});
});

test("a short text with a line break is edited in a field that keeps it", () => {
  const html = settingFields(fieldsOf([planned("lantern", { prompt: "\noil lamp\nbrass" })]), {});
  assert.match(html, /<textarea[^>]*>\n\noil lamp\nbrass<\/textarea>/);
});
