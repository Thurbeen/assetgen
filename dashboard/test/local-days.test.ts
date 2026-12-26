import assert from "node:assert/strict";
import { after, test } from "node:test";

const { TZ } = process.env;
process.env.TZ = "Asia/Tokyo";
after(() => {
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

const JUST_AFTER_MIDNIGHT_OF_5_MARCH = "2026-03-04T15:05:00Z";

const { batchTitles } = await import("../../core/src/runner/titles.ts");
const { versionTitle } = await import("../src/asset-versions.ts");
const { requestLine } = await import("../src/regenerate-lines.ts");
const { versionInFull } = await import("../web/asset-steps.ts");
const { loadRequests, openRequests } = await import("../web/regenerate.ts");

const REQUEST = {
  id: "ask-1",
  assets: ["lantern"],
  comment: "the handle is too thick",
  asked_at: JUST_AFTER_MIDNIGHT_OF_5_MARCH,
  asked_by: "owner",
  state: "open" as const,
  batches: [],
};

test("the asset page gives a version the reader's day", () => {
  const totals = { steps: 1, seconds: 1, cost: 0, without_seconds: 0, without_cost: 0 };
  const heading = { version: 2, title: "", at: JUST_AFTER_MIDNIGHT_OF_5_MARCH, comment: null, started_from: 1, totals };
  assert.match(versionInFull(heading), /Version 2<\/b> <span class="version-day">5 Mar</);
});

test("the asset page says on which of the reader's days a request was asked", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ requests: [REQUEST] }));
  await loadRequests();
  assert.match(openRequests("lantern"), /You asked on 5 Mar:/);
});

test("the command line gives a version and a request the reader's day", () => {
  assert.equal(versionTitle({ number: 2, at: JUST_AFTER_MIDNIGHT_OF_5_MARCH }), "Version 2 · 5 Mar");
  assert.match(requestLine(REQUEST), /asked by owner, 2026-03-05$/);
});

test("a dated batch title, which names the batch in a command, has the UTC day in every zone", () => {
  const entry = (name: string) => ({
    version: 2 as const,
    state: "queued" as const,
    added_at: JUST_AFTER_MIDNIGHT_OF_5_MARCH,
    batch: {
      version: 2 as const,
      name,
      title: "Lamps",
      project: "demo",
      round: name,
      workers: {},
      stages: [],
      assets: [],
    },
  });
  assert.deepEqual([...batchTitles([entry("b1"), entry("b2")]).values()], ["Lamps", "Lamps, 4 Mar"]);
});
