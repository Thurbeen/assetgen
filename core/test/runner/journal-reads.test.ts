import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { readEvents, recordEvent } from "../../src/runner/journal.ts";
import { makeWorld } from "./support.ts";

const AT = new Date("2026-11-01T10:00:00Z");
const eventsOf = (store: string) => join(store, "_pipeline", "events.jsonl");
const batchesIn = (store: string) => readEvents(store).map(({ data }) => data.batch);
const record = (store: string, batch: string) =>
  recordEvent(
    store,
    { type: "thurcast.batch.started", subject: batch, key: batch, correlation: batch, data: { batch } },
    AT,
  );

function storeWith(...batches: string[]): string {
  const { store } = makeWorld();
  for (const batch of batches) record(store, batch);
  return store;
}

function linesParsedBy(work: () => unknown): number {
  const parse = mock.method(JSON, "parse");
  try {
    work();
    return parse.mock.callCount();
  } finally {
    parse.mock.restore();
  }
}

test("a second read parses only the events that were added since", () => {
  const store = storeWith("lantern", "kettle", "stool");
  assert.equal(
    linesParsedBy(() => readEvents(store)),
    3,
  );
  assert.equal(
    linesParsedBy(() => readEvents(store)),
    0,
  );
  record(store, "barrel");
  assert.equal(
    linesParsedBy(() => readEvents(store)),
    1,
  );
  assert.deepEqual(batchesIn(store), ["lantern", "kettle", "stool", "barrel"]);
});

test("events given before stay as they were when more are added", () => {
  const store = storeWith("lantern");
  const before = readEvents(store);
  record(store, "kettle");
  readEvents(store).pop();
  assert.equal(before.length, 1);
  assert.deepEqual(batchesIn(store), ["lantern", "kettle"]);
});

test("a line that is still being written is read once it is complete", () => {
  const store = storeWith("lantern", "kettle");
  const whole = readFileSync(eventsOf(store), "utf8");
  writeFileSync(eventsOf(store), whole.slice(0, -20));
  assert.deepEqual(batchesIn(store), ["lantern"]);
  appendFileSync(eventsOf(store), whole.slice(-20));
  assert.deepEqual(batchesIn(store), ["lantern", "kettle"]);
});

test("a last line without a line end counts, once", () => {
  const store = storeWith("lantern", "kettle");
  writeFileSync(eventsOf(store), readFileSync(eventsOf(store), "utf8").trimEnd());
  assert.deepEqual(batchesIn(store), ["lantern", "kettle"]);
  appendFileSync(eventsOf(store), "\n");
  record(store, "stool");
  assert.deepEqual(batchesIn(store), ["lantern", "kettle", "stool"]);
});

const CHANGES: Record<string, (file: string, text: string) => void> = {
  "replaced by another file": (file, text) => {
    writeFileSync(`${file}.new`, text);
    renameSync(`${file}.new`, file);
  },
  "written again in place": (file, text) => writeFileSync(file, text),
};
const TEXTS: Record<string, { batches: string[] }> = {
  shorter: { batches: ["barrel"] },
  "as long": { batches: ["barrels", "kettle"] },
  longer: { batches: ["barrel", "bucket", "candle", "ladder"] },
};

for (const [how, change] of Object.entries(CHANGES))
  for (const [size, { batches }] of Object.entries(TEXTS))
    test(`a journal ${how}, ${size}, is read from its start`, () => {
      const store = storeWith("lantern", "kettle");
      assert.deepEqual(batchesIn(store), ["lantern", "kettle"]);
      change(eventsOf(store), readFileSync(eventsOf(storeWith(...batches)), "utf8"));
      assert.deepEqual(batchesIn(store), batches);
    });

test("a list from a second read of an unchanged journal belongs to its caller", () => {
  const store = storeWith("lantern", "kettle");
  readEvents(store);
  readEvents(store).pop();
  assert.deepEqual(batchesIn(store), ["lantern", "kettle"]);
});

const MANY = Array.from({ length: 100 }, (_, index) => `crate-${index}`);

test("an early event changed in place is read again, also while the last line has no line end", () => {
  const store = storeWith("lantern", ...MANY);
  writeFileSync(eventsOf(store), readFileSync(eventsOf(store), "utf8").trimEnd());
  readEvents(store);
  writeFileSync(eventsOf(store), readFileSync(eventsOf(store), "utf8").replaceAll("lantern", "candles"));
  assert.deepEqual(batchesIn(store), ["candles", ...MANY]);
});

test("a longer journal that differs far before its last line is read from its start", () => {
  const store = storeWith("lantern", ...MANY);
  readEvents(store);
  const changed = readFileSync(eventsOf(store), "utf8").replaceAll("lantern", "candles");
  writeFileSync(eventsOf(store), changed);
  record(store, "barrel");
  assert.deepEqual(batchesIn(store), ["candles", ...MANY, "barrel"]);
});
