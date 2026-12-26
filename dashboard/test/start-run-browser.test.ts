import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isHeld, runnerLockName, tryLock } from "../../core/src/runner/lock.ts";
import {
  addBatch,
  batch,
  cli,
  fakeWorker,
  makeWorld,
  stage,
  started,
  until,
  type World,
} from "../../core/test/runner/support.ts";
import { PRICE_PER_HOUR, RTX_4090, rentedBatch } from "../../core/test/rental/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "secret-for-start-run-tests";
const ROUTE = "/api/runs/start";

const JOB_MS = 400;
const twoStages = () => [
  stage("concept", { params: { sleep_ms: JOB_MS } }),
  stage("views", { needs: ["concept"], params: { sleep_ms: JOB_MS } }),
];

const rentals = (more: Record<string, unknown>) =>
  JSON.stringify({
    version: 2,
    rentals: { baseUrl: "http://127.0.0.1:9", prices: { [RTX_4090]: PRICE_PER_HOUR }, ...more },
  });

type AuditEntry = { who: string; action: string; code: number };

const auditOf = (file: string): AuditEntry[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as AuditEntry)
        .filter((entry) => entry.action === "run-start")
    : [];

type DashboardOn = { fleet?: boolean; env?: NodeJS.ProcessEnv };

async function dashboardOn(
  world: World,
  { fleet = true, env = {} }: DashboardOn = {},
): Promise<{ server: ChildProcess; base: string; audit: string }> {
  const root = join(world.store, "..");
  const secretFile = join(root, "secret");
  const audit = join(root, "audit.jsonl");
  writeFileSync(secretFile, SECRET);
  const config = join(root, "dashboard.json");
  writeFileSync(
    config,
    JSON.stringify({
      title: "Fixture",
      ...(fleet
        ? { fleet: { command: [join(root, "bin", "fleet")], access: { secret_file: secretFile }, audit } }
        : {}),
    }),
  );
  const { server, base } = await startDashboard(["--config", config, "--store", world.store], {
    env: { ...world.env, XDG_STATE_HOME: join(root, "state"), ...env },
  });
  return { server, base, audit };
}

const asPerson = (base: string) => ({
  "Content-Type": "application/json",
  "X-Thurcast-Fleet": "1",
  "X-Thurcast-Secret": SECRET,
  Origin: base,
});

const post = (base: string, body: unknown, headers: Record<string, string> = asPerson(base)) =>
  fetch(`${base}${ROUTE}`, { method: "POST", headers, body: JSON.stringify(body) });

const sorted = (values: string[]) => [...values].sort();

type Dialog = {
  text: string;
  stages: string[];
  confirm: boolean;
  refusal: string;
  estimate: string;
  rented: string[];
};

const readDialog = `(() => {
  const dialog = document.querySelector('dialog[open].start-run');
  return {
    text: dialog.textContent,
    stages: [...dialog.querySelectorAll('[data-run-stage]')].map((row) => row.textContent.replace(/\\s+/g, ' ').trim()),
    confirm: !dialog.querySelector('button[value="ok"]').disabled,
    refusal: dialog.querySelector('.start-run-refusal')?.textContent ?? '',
    estimate: dialog.querySelector('.start-run-estimate')?.textContent ?? '',
    rented: [...dialog.querySelectorAll('.start-run-rented li')].map((row) => row.textContent.replace(/\\s+/g, ' ').trim()),
  };
})()`;

async function openDialog(browser: Browser, base: string): Promise<Dialog> {
  await browser.open(`${base}/pipeline`, "document.querySelector('[data-action=\"start-run\"]')");
  await browser.evaluate(`document.querySelector('[data-action="start-run"]').click()`);
  await browser.until(`document.querySelector('dialog[open].start-run .start-run-plan')`, "the Start a run plan");
  return browser.evaluate<Dialog>(readDialog);
}

const COPY_TOASTS = `[...document.querySelectorAll('#toasts .toast')].filter((t) => /copy the commands|Commands copied/.test(t.textContent)).length`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const cancel = (browser: Browser) =>
  browser.evaluate(`document.querySelector('dialog[open].start-run button[value="cancel"]').click()`);

describe("Start a run", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let local: World;
  let twin: World;
  let rented: World;
  let localDashboard: { server: ChildProcess; base: string; audit: string };
  let rentedDashboard: { server: ChildProcess; base: string; audit: string };
  let scoped: World;
  let scopedDashboard: { server: ChildProcess; base: string; audit: string };
  let plainDashboard: { server: ChildProcess; base: string; audit: string };
  let stalled: World;
  let stalledPid: string;
  let stalledDashboard: { server: ChildProcess; base: string; audit: string };
  let browser: Browser;

  before(async () => {
    local = makeWorld();
    twin = makeWorld();
    for (const world of [local, twin])
      assert.equal(addBatch(world, batch(world, "b1", ["anvil", "barrel"], twoStages())).code, 0);
    rented = makeWorld();
    assert.equal(addBatch(rented, rentedBatch("b2", ["anvil", "barrel", "crate"])).code, 0);
    scoped = makeWorld();
    assert.equal(addBatch(scoped, batch(scoped, "b1", ["anvil"], twoStages())).code, 0);
    const scopes = join(scoped.store, "..", "systemd-run.log");
    writeFileSync(
      join(scoped.store, "..", "bin", "systemd-run"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${scopes}'\nwhile [ "\${1#--}" != "$1" ]; do shift; done\nexec "$@"\n`,
      { mode: 0o755 },
    );
    localDashboard = await dashboardOn(local);
    rentedDashboard = await dashboardOn(rented);
    scopedDashboard = await dashboardOn(scoped, { env: { INVOCATION_ID: "test-invocation" } });
    plainDashboard = await dashboardOn(twin, { fleet: false });
    stalled = makeWorld();
    stalledPid = join(stalled.store, "..", "stalled.pid");
    assert.equal(addBatch(stalled, batch(stalled, "b1", ["anvil"], twoStages())).code, 0);
    writeFileSync(
      join(stalled.store, "..", "bin", "systemd-run"),
      `#!/bin/sh\necho $$ > '${stalledPid}'\nexec node -e "setTimeout(() => {}, 60000)"\n`,
      { mode: 0o755 },
    );
    stalledDashboard = await dashboardOn(stalled, {
      env: { INVOCATION_ID: "test-invocation", THURCAST_RUN_LOCK_WAIT_MS: "500" },
    });
    browser = await Browser.launch(chromium as string);
    await browser.viewport({ name: "wide", width: 1440, height: 900, touch: false });
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
    });
  });

  after(async () => {
    await browser?.close();
    for (const running of [localDashboard, rentedDashboard, scopedDashboard, plainDashboard, stalledDashboard])
      running?.server.kill();
  });

  test("the dialog says which stage runs, for which assets, where, and how long the queue is", async () => {
    const dialog = await openDialog(browser, localDashboard.base);
    assert.deepEqual(dialog.stages, ["concept 2 assets: anvil, barrel on this machine's GPU"]);
    assert.match(dialog.text, /2 jobs of 1 batch can start now/);
    assert.equal(dialog.confirm, true);
    assert.equal(dialog.refusal, "");
    assert.equal(dialog.estimate, "");
    await cancel(browser);
    assert.deepEqual(started(local), []);
  });

  test("Copy commands still shows the batch commands for people who run it by hand", async () => {
    await openDialog(browser, localDashboard.base);
    const toastsBefore = await browser.evaluate<number>(COPY_TOASTS);
    await browser.evaluate(`document.querySelector('dialog[open].start-run [data-action="start-run-copy"]').click()`);
    await browser.until(`document.querySelector('dialog[open].start-run .start-run-commands')`, "the commands");
    const commands = await browser.evaluate<string>(
      `document.querySelector('dialog[open].start-run .start-run-commands').textContent`,
    );
    assert.match(commands, /batch run \[BATCH\]/);
    await browser.until(`${COPY_TOASTS} >= ${toastsBefore + 1}`, "the first copy's toast");
    await browser.evaluate(`document.querySelector('dialog[open].start-run [data-action="start-run-copy"]').click()`);
    await browser.until(`${COPY_TOASTS} >= ${toastsBefore + 2}`, "the second copy's toast");
    assert.equal(
      await browser.evaluate<number>(`document.querySelectorAll('dialog[open].start-run .start-run-commands').length`),
      1,
    );
    await cancel(browser);
  });

  const whileHeld = async (name: string, work: () => Promise<void>) => {
    const held = await tryLock(name, "a test holder");
    assert.ok("release" in held);
    try {
      await work();
    } finally {
      await held.release();
    }
  };

  test("a held runner lock refuses, with the reason in the dialog", async () => {
    await whileHeld(runnerLockName(local.store), async () => {
      const dialog = await openDialog(browser, localDashboard.base);
      assert.equal(dialog.confirm, false);
      assert.match(dialog.refusal, /another runner is working on this store/);
      await cancel(browser);
      const res = await post(localDashboard.base, {});
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /another runner/);
    });
    assert.deepEqual(started(local), []);
  });

  const dialogOf = async (world: World): Promise<Dialog> => {
    const { server, base } = await dashboardOn(world);
    try {
      const dialog = await openDialog(browser, base);
      await cancel(browser);
      return dialog;
    } finally {
      server.kill();
    }
  };
  const withSettings = (world: World, settings: Record<string, unknown>) =>
    writeFileSync(join(world.store, "_pipeline", "settings.json"), rentals({ enabled: true, ceiling: 5, ...settings }));

  test("a busy GPU refuses no run: a job that needs it is said to wait, and no other", async () => {
    const world = makeWorld();
    const workers = { fake: fakeWorker(world, 4000) };
    addBatch(world, { ...batch(world, "b1", ["anvil"], [stage("concept")]), workers });
    const onTheCpu = makeWorld();
    const cutout = {
      ...fakeWorker(onTheCpu),
      variants: { default: { min_vram_mib: 0 }, cuda: { min_vram_mib: 6000 } },
    };
    addBatch(onTheCpu, { ...batch(onTheCpu, "b1", ["anvil"], [stage("concept")]), workers: { fake: cutout } });
    for (const [each, waits] of [
      [world, true],
      [onTheCpu, false],
      [local, false],
    ] as const)
      await whileHeld(each.env.THURCAST_GPU_LOCK as string, async () => {
        const dialog = await dialogOf(each);
        assert.equal(dialog.confirm, true);
        assert.equal(/a job that needs it waits until it is free/.test(dialog.text), waits);
      });
  });

  test("a rented machine kept while a later local job waits for the GPU is said to be billed", async () => {
    const world = makeWorld();
    const spec = rentedBatch("b1", ["anvil"]);
    addBatch(world, {
      ...spec,
      workers: { ...spec.workers, fake: fakeWorker(world, 4000) },
      stages: [...spec.stages, stage("texture", { needs: ["shape"] })],
    });
    withSettings(world, { idleWindowSeconds: 60 });
    await whileHeld(world.env.THURCAST_GPU_LOCK as string, async () => {
      assert.match((await dialogOf(world)).text, /kept between jobs is billed while the run waits/);
    });
  });

  test("a rented batch with no known price is listed so, and does not hold back the local one", async () => {
    const world = makeWorld();
    addBatch(world, rentedBatch("b1", ["anvil"]));
    addBatch(world, batch(world, "b2", ["barrel"], [stage("concept")]));
    withSettings(world, { prices: {} });
    const dialog = await dialogOf(world);
    assert.equal(dialog.confirm, true);
    assert.deepEqual(dialog.stages, ["concept 1 asset: barrel on this machine's GPU"]);
    assert.match(dialog.rented.join(), /Shape for anvil 1 job, cost not known/);
    assert.equal(dialog.estimate, "");
  });

  test("two rented batches are never one start: each is listed with its cost and opens its own plan", async () => {
    const world = makeWorld();
    const [fits, tooDear] = [rentedBatch("fits", ["anvil"]), rentedBatch("dear", ["barrel"])];
    Object.assign(fits.workers["gpu"]?.rental ?? {}, { max_cost: 1 });
    Object.assign(tooDear.workers["gpu"]?.rental ?? {}, { gpu_type: "NVIDIA Dear 80" });
    for (const each of [fits, tooDear]) addBatch(world, each);
    withSettings(world, { prices: { [RTX_4090]: PRICE_PER_HOUR, "NVIDIA Dear 80": 1000 } });
    const { server, base } = await dashboardOn(world);
    try {
      const dialog = await openDialog(browser, base);
      assert.equal(dialog.confirm, false);
      assert.deepEqual(dialog.stages, []);
      assert.equal(dialog.rented.length, 2);
      assert.match(dialog.rented.join("\n"), /Shape for anvil 1 job, about \$0\.09/);
      assert.match(dialog.rented.join("\n"), /Shape for barrel 1 job, about \$100\.00: .*ceiling/);
      await browser.evaluate(`document.querySelector('[data-action="start-rented"][data-batch="fits"]').click()`);
      await browser.until(`document.querySelector('dialog[open].start-run .start-run-estimate')`, "the plan of one");
      const one = await browser.evaluate<Dialog>(readDialog);
      assert.equal(one.confirm, true);
      assert.deepEqual(one.stages, [`shape 1 asset: anvil on a rented ${RTX_4090}`]);
      assert.deepEqual(one.rented, []);
      assert.match(one.estimate, /about \$0\.09 estimated, limited to \$1\.00, at up to \$0\.89 per hour/);
      await cancel(browser);
    } finally {
      server.kill();
    }
  });

  test("a person's start says nothing of the agent cap, which does not hold it", async () => {
    const world = makeWorld();
    addBatch(world, rentedBatch("b1", ["anvil"]));
    withSettings(world, { agentCap: 0.01 });
    const dialog = await dialogOf(world);
    assert.equal(dialog.confirm, true);
    assert.doesNotMatch(dialog.text, /agent/);
  });

  test("a queue that waits for an approval says that nothing can start, not the agent cap or a busy GPU", async () => {
    const world = makeWorld();
    const spec = rentedBatch("b1", ["anvil"]);
    addBatch(world, {
      ...spec,
      workers: { ...spec.workers, fake: fakeWorker(world, 4000) },
      stages: [
        { ...stage("concept"), gate: "owner" },
        ...spec.stages.map((each) => ({ ...each, needs: ["concept"] })),
        stage("texture", { needs: ["shape"] }),
      ],
    });
    withSettings(world, { agentCap: 0 });
    assert.equal(cli(world, "run").code, 0);
    await whileHeld(world.env.THURCAST_GPU_LOCK as string, async () => {
      const dialog = await dialogOf(world);
      assert.equal(dialog.confirm, false);
      assert.match(dialog.refusal, /no job that runs on this computer can start now/);
    });
  });

  test("a store that no runner works on, or that is gone, says so in the dialog", async () => {
    const goneWorld = makeWorld();
    const dialog = await dialogOf(makeWorld({ initialised: false }));
    assert.equal(dialog.confirm, false);
    assert.match(dialog.refusal, /nothing can be run on this store/);
    const { server, base } = await dashboardOn(goneWorld);
    try {
      rmSync(goneWorld.store, { recursive: true });
      const answer = await post(base, { dry_run: true });
      assert.equal(answer.status, 409);
      const { error } = (await answer.json()) as { error: string };
      assert.match(error, /cannot be found: mount its disk, or change its folder on the Settings page/);
    } finally {
      server.kill();
    }
  });

  test("a redo that waits in a done batch can be started", async () => {
    const world = makeWorld();
    addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" })]));
    assert.equal(cli(world, "run").code, 0);
    const { server, base } = await dashboardOn(world);
    try {
      const redo = { asset: "anvil", round: "r1", stage: "concept", decision: "redo", comment: "rounder" };
      const sent = await fetch(`${base}/api/stage-reviews`, {
        method: "POST",
        headers: asPerson(base),
        body: JSON.stringify(redo),
      });
      assert.equal(sent.status, 200, await sent.text());
      const dialog = await openDialog(browser, base);
      assert.deepEqual(dialog.stages, ["concept 1 asset: anvil on this machine's GPU"]);
      assert.equal(dialog.confirm, true);
      await cancel(browser);
    } finally {
      server.kill();
    }
  });

  test("an agent's request is refused with 403 and starts nothing", async () => {
    const asAgent = { ...asPerson(localDashboard.base), "X-Thurcast-Task": "some-agent" };
    const res = await post(localDashboard.base, {}, asAgent);
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as { error: string }).error, /only a person starts a run/);
    const { Origin: _origin, ...outside } = asPerson(localDashboard.base);
    assert.equal((await post(localDashboard.base, {}, outside)).status, 403);
    assert.deepEqual(started(local), []);
  });

  test("with renting on, the dialog shows the estimate and the ceiling, and a run past the ceiling is refused", async () => {
    const settings = join(rented.store, "_pipeline", "settings.json");
    writeFileSync(settings, rentals({ enabled: true, ceiling: 5 }));
    const under = await openDialog(browser, rentedDashboard.base);
    assert.deepEqual(under.stages, [`shape 3 assets: anvil, barrel, crate on a rented ${RTX_4090}`]);
    assert.match(under.estimate, /\$0\.24 estimated/);
    assert.match(under.estimate, /ceiling \$5\.00/);
    assert.equal(under.confirm, true);
    await cancel(browser);

    writeFileSync(settings, rentals({ enabled: true, ceiling: 0.05 }));
    const over = await openDialog(browser, rentedDashboard.base);
    assert.match(over.estimate, /ceiling \$0\.05/);
    assert.equal(over.confirm, false);
    assert.match(over.refusal, /ceiling/);
    await cancel(browser);
    const res = await post(rentedDashboard.base, { batch: "b2" });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /ceiling/);
    assert.equal(existsSync(join(rented.store, "_pipeline", "rentals")), false);
    assert.deepEqual(started(rented), []);
  });

  test("with renting off, a batch placed on a rented GPU is named as refused and nothing can start", async () => {
    writeFileSync(join(rented.store, "_pipeline", "settings.json"), rentals({ enabled: false, ceiling: 5 }));
    const dialog = await openDialog(browser, rentedDashboard.base);
    assert.deepEqual(dialog.stages, []);
    assert.equal(dialog.estimate, "");
    assert.equal(dialog.confirm, false);
    assert.match(dialog.refusal, /batch b2 is refused: .*rentals\.enabled is not true/);
    await cancel(browser);
    assert.equal((await post(rentedDashboard.base, {})).status, 409);
    assert.deepEqual(started(rented), []);
  });

  test("without access control the dialog still opens, says why it cannot start, and keeps Copy commands", async () => {
    await browser.open(`${plainDashboard.base}/pipeline`, "document.querySelector('[data-action=\"start-run\"]')");
    await browser.evaluate(`document.querySelector('[data-action="start-run"]').click()`);
    await browser.until(`document.querySelector('dialog[open].start-run .start-run-plan')`, "the Start a run plan");
    assert.equal(
      await browser.evaluate(`document.querySelector('input[name="secret"]')`),
      null,
      "no secret is asked for",
    );
    const dialog = await browser.evaluate<Dialog>(readDialog);
    assert.equal(dialog.confirm, false);
    assert.match(dialog.refusal, /the plan could not be read: .*fleet\.access/);
    assert.doesNotMatch(dialog.text, /can start now/);
    assert.equal(
      await browser.evaluate<boolean>(
        `Boolean(document.querySelector('dialog[open].start-run [data-action="start-run-copy"]'))`,
      ),
      true,
    );
    await cancel(browser);
  });

  test("a run that never takes the lock is reported as not started, in the dialog's toast", async () => {
    await openDialog(browser, stalledDashboard.base);
    await browser.evaluate(`document.querySelector('dialog[open].start-run button[value="ok"]').click()`);
    await browser.until(
      `/Run not started/.test(document.getElementById('toasts')?.textContent ?? '')`,
      "the refusal toast",
    );
    const toasts = await browser.evaluate<string>(`document.getElementById('toasts').textContent`);
    assert.match(toasts, /did not take the runner lock/);
    assert.doesNotMatch(toasts, /Run started/);
    assert.equal(isHeld(runnerLockName(stalled.store)), false);
    const pid = Number(readFileSync(stalledPid, "utf8"));
    await until(() => !alive(pid), "the stalled run to be stopped", 3000);
  });

  test("under systemd the run gets a scope of its own, so restarting the service leaves it running", async () => {
    assert.equal((await post(scopedDashboard.base, {})).status, 200);
    await until(() => started(scoped).length >= 2, "both jobs to start");
    const scopes = readFileSync(join(scoped.store, "..", "systemd-run.log"), "utf8");
    assert.match(scopes, /^--user --scope --quiet --collect --unit=thurcast-run-\S+ \S+ \S+launch\.mjs batch run /);
    await until(() => !isHeld(runnerLockName(scoped.store)), "the run to end");
  });

  test("confirm starts the same jobs `batch run` starts, audits the start, and the run outlives the dashboard", async () => {
    assert.equal(cli(twin, "run").code, 0);
    const byTheCli = sorted(started(twin));
    assert.equal(byTheCli.length, 4);
    const auditedBefore = auditOf(localDashboard.audit).length;

    await openDialog(browser, localDashboard.base);
    await browser.evaluate(`document.querySelector('dialog[open].start-run button[value="ok"]').click()`);
    await browser.until(`/Run started/.test(document.getElementById('toasts')?.textContent ?? '')`, "the start toast");
    assert.deepEqual(
      auditOf(localDashboard.audit)
        .slice(auditedBefore)
        .map(({ who, code }) => ({ who, code })),
      [{ who: "secret", code: 0 }],
    );

    const { server } = localDashboard;
    const stopped = new Promise<number | null>((resolve) => server.once("exit", (code) => resolve(code)));
    server.kill("SIGTERM");
    assert.equal(await stopped, 0);
    await until(() => started(local).length >= byTheCli.length, "every job to start after the dashboard stopped");
    assert.deepEqual(sorted(started(local)), byTheCli);
    await until(() => !isHeld(runnerLockName(local.store)), "the run to end");
  });
});
