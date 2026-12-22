import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSettings, setRentalsEnabled, SETTINGS_FILE } from "../../src/rental/settings.ts";

function store(t: { after: (cleanup: () => void) => void }, settings?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "thurcast-settings-"));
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

const deadPid = () =>
  spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();

for (const left of ["no lock", "a lock of a dead process"])
  test(`rental changes written by several processes at once are all kept, starting from ${left}`, async (t) => {
    const root = store(t, { version: 2, rentals: { enabled: false } });
    if (left !== "no lock") writeFileSync(join(root, `${SETTINGS_FILE}.lock`), deadPid());
    const settings = new URL("../../src/rental/settings.ts", import.meta.url).href;
    const writers = 4;
    const changesEach = 25;
    const writer = (name: string) =>
      new Promise<number | null>((resolve) => {
        const script = `import { changeRentals } from ${JSON.stringify(settings)};
for (let i = 0; i < ${changesEach}; i++)
  changeRentals(${JSON.stringify(root)}, (rentals) => ({ ...rentals, prices: { ...rentals.prices, [${JSON.stringify(name)} + i]: 1 } }));`;
        spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "inherit" }).on("exit", resolve);
      });

    const codes = await Promise.all(Array.from({ length: writers }, (_, index) => writer(`gpu-${index}-`)));

    assert.deepEqual(codes, Array(writers).fill(0));
    assert.equal(Object.keys(readSettings(root).rentals?.prices ?? {}).length, writers * changesEach);
  });

test("a settings lock left by a process that died does not block the next change", (t) => {
  const root = store(t, { version: 2, rentals: { enabled: false } });
  writeFileSync(join(root, `${SETTINGS_FILE}.lock`), deadPid());

  setRentalsEnabled(root, true);

  assert.equal(readSettings(root).rentals?.enabled, true);
});

test("an empty settings lock older than a writer needs is broken", (t) => {
  const root = store(t, { version: 2, rentals: { enabled: false } });
  const lock = join(root, `${SETTINGS_FILE}.lock`);
  writeFileSync(lock, "");
  const longAgo = new Date(Date.now() - 60_000);
  utimesSync(lock, longAgo, longAgo);

  setRentalsEnabled(root, true);

  assert.equal(readSettings(root).rentals?.enabled, true);
});
