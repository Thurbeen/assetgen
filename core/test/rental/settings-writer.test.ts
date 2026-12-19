import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSettings, setRentalsEnabled, SETTINGS_FILE } from "../../src/rental/settings.ts";

function store(t: { after: (cleanup: () => void) => void }, settings?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "assetsmith-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (settings !== undefined) {
    mkdirSync(join(root, "_pipeline"));
    writeFileSync(join(root, SETTINGS_FILE), JSON.stringify(settings));
  }
  return root;
}

test("switching rentals on creates the settings file with nothing else set", (t) => {
  const root = store(t);
  setRentalsEnabled(root, true);
  assert.deepEqual(readSettings(root), { version: 2, rentals: { enabled: true } });
});

test("switching rentals off keeps every other setting", (t) => {
  const root = store(t, { version: 2, rentals: { enabled: true, ceiling: 7, prices: { "gpu-a": 0.5 } } });
  setRentalsEnabled(root, false);
  assert.deepEqual(readSettings(root), {
    version: 2,
    rentals: { enabled: false, ceiling: 7, prices: { "gpu-a": 0.5 } },
  });
  assert.equal(readFileSync(join(root, SETTINGS_FILE), "utf8").endsWith("\n"), true);
});
