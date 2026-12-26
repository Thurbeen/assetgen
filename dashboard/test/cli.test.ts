import { shownIn } from "./command-support.ts";
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { readReviews } from "../../core/src/runner/plan.ts";
import { PROFILE } from "../../core/test-klein/support.ts";
import {
  addBatch,
  batch,
  fakeWorker,
  cli as coreCli,
  makeWorld,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { COMMANDS } from "../src/cli.ts";
import { PERSONAL_WRITES, ROUTES, type Scope } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";
import { Refused } from "../src/review.ts";
import { settingsAction } from "../src/settings.ts";
import { startDashboard } from "./dashboard-server.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");
const SERVER = join(import.meta.dirname, "..", "src", "server.ts");
const DESIGNS = ["design-1.png", "design-2.png", "design-3.png"];
const TOKEN = "launch-token-for-the-test";

type Side = { world: World; config: string };

function side(): Side {
  const world = makeWorld({ initialised: false });
  return { world, config: join(tempDir("cli-config"), "dashboard.json") };
}

function run(at: Side, ...args: string[]) {
  const done = spawnSync(process.execPath, [CLI, ...args, "--config", at.config, "--json"], {
    env: at.world.env,
    encoding: "utf8",
    timeout: 300_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

function json(at: Side, ...args: string[]): unknown {
  const done = run(at, ...args);
  assert.equal(done.code, 0, `${args.join(" ")}: exit ${done.code}\n${done.stdout}\n${done.stderr}`);
  return JSON.parse(done.stdout);
}

async function serve(at: Side): Promise<{ base: string; server: ChildProcess }> {
  return startDashboard(["--config", at.config], {
    env: { ...at.world.env, THURCAST_APP_TOKEN: TOKEN },
    stdin: "pipe",
  });
}

const post = async (url: string, body: unknown) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-thurcast-fleet": "1", "x-thurcast-secret": TOKEN },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
};

const get = async (url: string) => {
  const res = await fetch(url);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
};

function useProjectConfig(at: Side) {
  const project = join(tempDir("cli-project"), "project.json");
  writeFileSync(project, JSON.stringify(PROFILE));
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  config.projects[0].project_config = project;
  writeFileSync(at.config, JSON.stringify(config));
}

function previewBatchFile(at: Side): string {
  const file = join(tempDir("cli-batch"), "previews.json");
  const preview = batch(
    at.world,
    "previews-kettle",
    [{ id: "kettle", kind: "hero", brief: { prompt: "One kettle", seed: 7 }, params: {} }],
    [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
  );
  writeFileSync(file, JSON.stringify(preview));
  return file;
}

type Gate = { id: string; waiting: { asset: string; batch: string; round: string; stage: string }[] };

const whatWaits = (gates: Gate[]) =>
  gates
    .filter(({ waiting }) => waiting.length > 0)
    .map((gate) => ({
      ...gate,
      waiting: gate.waiting.map(({ asset, batch, round, stage }) => ({ asset, batch, round, stage })),
    }));

describe("the command line does what the app does", () => {
  const cli = side();
  const app = side();
  let base: string;
  let server: ChildProcess | undefined;
  const gatesOfRoute = async () => ((await get(`${base}/p/demo/api/workflow`)) as { gates: Gate[] }).gates;
  const project = (at: Side) => ({ id: "demo", name: "Demo", profile: "generic", store: at.world.store });

  before(async () => {
    ({ base, server } = await serve(app));
  });

  after(() => server?.kill());

  test("project create answers as the setup wizard does", async () => {
    const created = json(
      cli,
      "project",
      "create",
      "demo",
      "--name",
      "Demo",
      "--profile",
      "generic",
      "--store",
      cli.world.store,
    );
    assert.deepEqual(created, await post(`${base}/api/onboarding/project`, project(app)));
    assert.deepEqual(
      (json(cli, "project", "list") as { projects: { id: string }[] }).projects.map((p) => p.id),
      ["demo"],
    );
  });

  test("a preview batch runs on the stub worker and gate 1 lists it as the route does", async () => {
    for (const at of [cli, app]) {
      useProjectConfig(at);
      assert.deepEqual(json(at, "batch", "add", previewBatchFile(at)), {
        added: "previews-kettle",
        title: "Preview for kettle",
        state: "queued",
      });
      assert.equal((json(at, "batch", "run", "--all") as { ok: boolean }).ok, true);
    }
    server?.kill();
    ({ base, server } = await serve(app));
    const gates = json(cli, "gate", "list") as Gate[];
    assert.deepEqual(
      gates.find((gate) => gate.id === "preview")?.waiting.map((w) => w.asset),
      ["kettle"],
    );
    assert.deepEqual(whatWaits(gates), whatWaits(await gatesOfRoute()));
  });

  test("gate pick, repick and restore answer as the pick route does", async () => {
    const seen = shownIn(json(cli, "sheet", "previews", "kettle"));
    const pick = (design: number, replace: boolean, restore = false) =>
      post(`${base}/p/demo/api/designs/pick`, { asset: "kettle", round: "r1", design, replace, restore });
    assert.deepEqual(json(cli, "gate", "pick", "kettle", "r1", "2", ...seen), await pick(2, false));
    assert.deepEqual(json(cli, "gate", "repick", "kettle", "r1", "3", ...seen), await pick(3, true));
    assert.deepEqual(json(cli, "gate", "restore", "kettle", "r1", "2", ...seen), await pick(2, true, true));
    assert.deepEqual(whatWaits(json(cli, "gate", "list") as Gate[]), whatWaits(await gatesOfRoute()));
  });

  test("a refused pick exits 1 with the route's error as JSON on stderr", async () => {
    const done = run(cli, "gate", "pick", "kettle", "r1", "9", ...shownIn(json(cli, "sheet", "previews", "kettle")));
    assert.equal(done.code, 1);
    const res = await fetch(`${base}/p/demo/api/designs/pick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asset: "kettle", round: "r1", design: 9 }),
    });
    assert.equal(res.status, 409);
    assert.deepEqual(JSON.parse(done.stderr), await res.json());
  });

  test("restore refuses a design that was never picked, as the route does", async () => {
    const done = run(cli, "gate", "restore", "kettle", "r1", "1", ...shownIn(json(cli, "sheet", "previews", "kettle")));
    assert.equal(done.code, 1);
    const res = await fetch(`${base}/p/demo/api/designs/pick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ asset: "kettle", round: "r1", design: 1, replace: true, restore: true }),
    });
    assert.equal(res.status, 409);
    const refused = (await res.json()) as { error: string };
    assert.match(refused.error, /design 1 of round r1 is not an earlier pick of kettle/);
    assert.deepEqual(JSON.parse(done.stderr), refused);
  });

  test("settings set never turns rentals on", () => {
    const done = run(cli, "settings", "set", "rentals", "on");
    assert.equal(done.code, 1);
    assert.deepEqual(json(cli, "settings", "set", "rentals", "off"), { ok: true, enabled: false });
    assert.equal((json(cli, "settings", "get") as { rental: { enabled: boolean } }).rental.enabled, false);
  });

  test("a batch run with a failed job prints its report and exits 1", () => {
    const file = join(tempDir("cli-batch"), "broken.json");
    writeFileSync(
      file,
      JSON.stringify(batch(cli.world, "broken", ["lamp"], [stage("shape", { params: { fail: "no mesh" } })])),
    );
    assert.equal(run(cli, "batch", "add", file).code, 0);
    const done = run(cli, "batch", "run", "broken");
    assert.equal(done.code, 1, done.stderr);
    assert.equal((JSON.parse(done.stdout) as { ok: boolean }).ok, false);
  });

  test("settings set rentals off goes through the settings route's action, so the audit records it", () => {
    const root = tempDir("cli-audit");
    writeFileSync(join(root, "secret"), "a-secret-for-the-test");
    const audited = { ...cli, config: join(root, "dashboard.json") };
    const listed = JSON.parse(readFileSync(cli.config, "utf8"));
    writeFileSync(
      audited.config,
      JSON.stringify({
        ...listed,
        fleet: {
          command: ["true"],
          access: { secret_file: join(root, "secret") },
          audit: join(root, "audit.jsonl"),
          actions_per_minute: 1000,
        },
      }),
    );
    assert.deepEqual(json(audited, "settings", "set", "rentals", "off"), { ok: true, enabled: false });
    assert.match(readFileSync(join(root, "audit.jsonl"), "utf8"), /"action":"rentals"/);
  });

  test("usage errors exit 2", () => {
    assert.equal(run(cli, "gate", "fly").code, 2);
    assert.equal(run(cli, "gate", "pick", "kettle", "r1", "x").code, 2);
  });
});

describe("the command line cannot start", () => {
  test("a Node that cannot load it exits 3 with a JSON error, never the refused code", () => {
    const done = spawnSync(process.execPath, ["--no-experimental-strip-types", CLI, "gate", "list", "--json"], {
      encoding: "utf8",
    });
    assert.equal(done.status, 3, done.stderr);
    assert.match((JSON.parse(done.stderr) as { error: string }).error, /the command line could not start/);
  });
});

describe("a command and its route share one function", () => {
  const routes = ROUTES as Record<string, unknown>;
  const SERVER_SOURCE = readFileSync(SERVER, "utf8");
  const REPORTS_SOURCE = readFileSync(join(dirname(SERVER), "report-answers.ts"), "utf8");

  test("every command that names a route runs that route's operation and answers with what it returns", async () => {
    const routed = Object.entries(COMMANDS).filter(([, command]) => command.route);
    assert.ok(routed.length >= 12);
    for (const [name, command] of routed) {
      const route = command.route as string;
      const real = routes[route];
      assert.ok(real, `${name} names ${route}, which is not a route`);
      const answer = { assets: [], steps: [], route };
      const calls: unknown[][] = [];
      routes[route] = (...args: unknown[]) => {
        calls.push(args);
        return answer;
      };
      try {
        const result = await command.run({
          args: ["kettle", "r1", "2"],
          values: {
            json: true,
            help: false,
            check: false,
            "confirm-empty": false,
            name: "Demo",
            profile: "generic",
            store: "/nowhere",
          },
          scope: () =>
            ({
              config: { id: "demo", store: import.meta.dirname },
              dashboard: { projects: [] },
              env: {},
            }) as unknown as Scope,
        });
        assert.equal(calls.length, 1, `${name} did not call the ${route} operation`);
        assert.deepEqual(result, answer);
      } finally {
        routes[route] = real;
      }
    }
  });

  test("review pass records the QA decision the app records at a QA gate", async () => {
    const real = routes["POST /api/stage-reviews"];
    const sent: unknown[] = [];
    routes["POST /api/stage-reviews"] = (_scope: unknown, body: unknown) => sent.push(body);
    try {
      await COMMANDS["review pass"]?.run({
        args: ["kettle", "r1", "qa"],
        values: { json: true, help: false, check: false, "confirm-empty": false },
        scope: () => ({}) as Scope,
      });
    } finally {
      routes["POST /api/stage-reviews"] = real;
    }
    assert.deepEqual(sent, [{ asset: "kettle", round: "r1", stage: "qa", decision: "qa-passed", comment: "" }]);
  });

  test("the server answers every one of those routes through the same table", () => {
    assert.ok(SERVER_SOURCE.includes("await ROUTES[route](scope, body)"), "a personal write runs its table entry");
    const answeredPerProject = "GET /api/start";
    for (const route of Object.keys(ROUTES).filter((each) => each !== answeredPerProject))
      assert.ok(
        route in PERSONAL_WRITES ||
          [SERVER_SOURCE, REPORTS_SOURCE].some((source) => source.includes(`ROUTES["${route}"]`)),
        route,
      );
  });
});

describe("settings set changes a storage root with the settings route's own action", () => {
  const at = side();
  const audit = join(tempDir("cli-roots-audit"), "audit.jsonl");
  const elsewhere = tempDir("cli-roots");

  before(() => {
    json(at, "project", "create", "demo", "--name", "Demo", "--profile", "generic", "--store", at.world.store);
    writeFileSync(join(at.world.store, "kettle.txt"), "an asset folder stands in here");
    const secret = join(elsewhere, "secret");
    writeFileSync(secret, "a-secret-for-the-test");
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    const fleet = { command: ["true"], access: { secret_file: secret }, audit, actions_per_minute: 1000 };
    writeFileSync(at.config, JSON.stringify({ ...config, fleet }));
  });

  test("a check is audited as roots-check and changes nothing", () => {
    const report = json(at, "settings", "set", "store", join(elsewhere, "new-store"), "--check") as { ok: boolean };
    assert.equal(report.ok, true);
    assert.match(readFileSync(audit, "utf8"), /"action":"roots-check"/);
    assert.equal(JSON.parse(readFileSync(at.config, "utf8")).projects[0].store, at.world.store);
  });

  test("a check that finds a problem prints its report and exits 1", () => {
    const file = join(elsewhere, "a-file");
    writeFileSync(file, "not a folder");
    const done = run(at, "settings", "set", "store", file, "--check");
    assert.equal(done.code, 1, done.stderr);
    const report = JSON.parse(done.stdout) as { ok: boolean; problems: string[] };
    assert.equal(report.ok, false);
    assert.match(report.problems.join("; "), /is not a folder/);
  });

  test("a body that is not an object is a 400 refusal, not a crash", async () => {
    const dashboard = loadDashboard(at.config, undefined);
    const config = dashboard.projects[0] as Scope["config"];
    for (const body of [5, "store", null, ["store"]])
      await assert.rejects(
        () => settingsAction(dashboard, config, undefined, "test", "roots", body, process.env),
        (error: unknown) => error instanceof Refused && error.status === 400,
      );
  });

  test("an unreadable folder is refused by name", () => {
    const locked = join(elsewhere, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const done = run(at, "settings", "set", "store", locked, "--check");
      assert.equal(done.code, 1, done.stderr);
      assert.match((JSON.parse(done.stderr) as { error: string }).error, new RegExp(`${locked} cannot be read`));
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("a dangling link at the target is refused by name", () => {
    const link = join(elsewhere, "dangling");
    symlinkSync(join(elsewhere, "gone"), link);
    const done = run(at, "settings", "set", "store", link, "--confirm-empty");
    assert.equal(done.code, 1, done.stderr);
    assert.match((JSON.parse(done.stderr) as { error: string }).error, new RegExp(`${link} cannot be made`));
  });

  test("an empty new store needs --confirm-empty, then the config names it", () => {
    const target = join(elsewhere, "new-store");
    const refused = run(at, "settings", "set", "store", target);
    assert.equal(refused.code, 1);
    assert.match((JSON.parse(refused.stderr) as { error: string }).error, /confirm/);
    json(at, "settings", "set", "store", target, "--confirm-empty");
    assert.equal(JSON.parse(readFileSync(at.config, "utf8")).projects[0].store, target);
    assert.match(readFileSync(audit, "utf8"), /"action":"roots"/);
  });
});

describe("the command line warns of the agent cap as the route does", () => {
  const at = side();
  let base: string;
  let server: ChildProcess | undefined;
  const fleetTask = (env: NodeJS.ProcessEnv) => ({ ...at.world.env, ...env });
  const runAs = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [CLI, ...args, "--config", at.config, ...(args.includes("--text") ? [] : ["--json"])],
        { env: fleetTask(env) },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  const WARNING =
    /^this would be refused at the start: .*agent cap of \$0\.00, and no budget is granted; a person can start it on the page$/;
  const warningOf = (answer: string) => (JSON.parse(answer) as { warning: string }).warning;
  const rentable = () => ({
    ...fakeWorker(at.world),
    rental: {
      image: "example/fake:1",
      gpu_type: "NVIDIA GeForce RTX 4090",
      port: 8188,
      startup_seconds: 60,
      seconds_per_job: 30,
    },
  });
  const shown = async (sheet: string, asset: string) =>
    shownIn(JSON.parse((await runAs({}, "sheet", sheet, asset)).stdout));
  const SAID = ["--session", "props", "--words", "the first one"];
  const pickRoute = (headers: Record<string, string>) =>
    fetch(`${base}/p/demo/api/designs/pick`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ asset: "kettle", round: "r1", design: 1 }),
    });

  before(async () => {
    mkdirSync(join(at.world.store, "_pipeline"), { recursive: true });
    writeFileSync(join(at.world.store, "_pipeline", "store.json"), JSON.stringify({ version: 2 }));
    const preview = batch(
      at.world,
      "previews-kettle",
      [{ id: "kettle", kind: "hero", brief: { prompt: "One kettle", seed: 7 }, params: {} }],
      [stage("preview", { gate: "owner", params: { files: DESIGNS } })],
    );
    assert.equal(addBatch(at.world, preview).code, 0);
    coreCli(at.world, "run");
    writeFileSync(
      join(at.world.store, "_pipeline", "settings.json"),
      JSON.stringify({ version: 2, rentals: { enabled: true, ceiling: 5 } }),
    );
    const folder = tempDir("cli-cap");
    const project = join(folder, "project.json");
    writeFileSync(project, JSON.stringify(PROFILE));
    const batchA = join(folder, "batch-a.json");
    writeFileSync(
      batchA,
      JSON.stringify({
        name: "a1",
        project: "Fixture",
        rental: {
          image: "example/klein:1",
          gpu_type: "NVIDIA GeForce RTX 4090",
          port: 8188,
          startup_seconds: 60,
          seconds_per_job: 30,
        },
      }),
    );
    writeFileSync(
      at.config,
      JSON.stringify({ projects: [{ id: "demo", store: at.world.store, project_config: project, batch_a: batchA }] }),
    );
    ({ base, server } = await serve(at));
  });

  after(() => server?.kill());

  test("a Fleet Task's pick that would rent is queued with the same estimate and warning as on the route", async () => {
    const done = await runAs(
      { FLEET_TASK: "kettle-builder" },
      "gate",
      "pick",
      "kettle",
      "r1",
      "1",
      ...(await shown("previews", "kettle")),
      ...SAID,
    );
    const route = await pickRoute({ "x-thurcast-task": "kettle-builder" });
    assert.equal(route.status, 200);
    assert.equal(done.code, 0, done.stderr);
    const answer = JSON.parse(done.stdout) as { estimate: { runsOn: string }; warning: string };
    assert.deepEqual(answer, await route.json());
    assert.equal(answer.estimate.runsOn, "rented");
    assert.match(answer.warning, WARNING);
  });

  test("a pick whose batch cannot be queued is recorded once, and the repeat queues it", async () => {
    const queue = join(at.world.store, "_pipeline", "queue");
    const picks = () => readReviews(at.world.store).filter(({ asset }) => asset === "kettle");
    const pickTheSecond = async () =>
      runAs({}, "gate", "pick", "kettle", "r1", "2", ...(await shown("previews", "kettle")));
    const before = picks().length;
    chmodSync(queue, 0o555);
    const failed = await pickTheSecond();
    chmodSync(queue, 0o755);
    assert.notEqual(failed.code, 0);
    assert.equal(picks().length, before + 1);

    const repeat = await pickTheSecond();

    assert.equal(repeat.code, 0, repeat.stderr);
    assert.equal(picks().length, before + 1);
    assert.match(readFileSync(join(queue, "a1-kettle.json"), "utf8"), /design-2\.png/);
  });

  test("a command line call that names no Task counts as an agent's too", async () => {
    const done = await runAs({}, "gate", "pick", "kettle", "r1", "1", ...(await shown("previews", "kettle")));
    assert.equal(done.code, 0, done.stderr);
    assert.match(warningOf(done.stdout), WARNING);
  });

  test("a batch added from the command line that would rent is queued with a warning, on a line for a person too", async () => {
    const file = join(tempDir("cli-cap-batch"), "rented.json");
    const rented = batch(at.world, "rented", ["stool"], [stage("shape", { placement: "rented" })], {
      workers: { fake: rentable() },
    });
    writeFileSync(file, JSON.stringify(rented));
    const done = await runAs({ FLEET_TASK: "kettle-builder" }, "batch", "add", file);
    assert.equal(done.code, 0, done.stderr);
    assert.match(warningOf(done.stdout), WARNING);
    assert.equal((await runAs({}, "batch", "stop", "rented", "--reason", "a person looks first")).code, 0);
    const lines = await runAs({ FLEET_TASK: "kettle-builder" }, "batch", "resume", "rented", "--text");
    assert.match(
      lines.stdout,
      /^batch Shape for stool: resumed\nestimate: rented, no history yet\nwarning: this would be refused/,
    );
  });

  test("a batch added with no Task named is queued with a warning too", async () => {
    const file = join(tempDir("cli-cap-batch"), "rented.json");
    writeFileSync(
      file,
      JSON.stringify(
        batch(at.world, "unnamed", ["stool"], [stage("shape", { placement: "rented" })], {
          workers: { fake: rentable() },
        }),
      ),
    );
    const done = await runAs({}, "batch", "add", file);
    assert.equal(done.code, 0, done.stderr);
    assert.match(warningOf(done.stdout), WARNING);
  });

  test("a resume of a rented batch and a redo that would rent are answered with a warning, the redo as on the route", async () => {
    const local = batch(at.world, "drawn-here", ["stool"], [stage("shape")]);
    assert.equal(addBatch(at.world, local).code, 0);
    assert.equal(coreCli(at.world, "run", "--batch", "drawn-here").code, 0);
    const file = join(tempDir("cli-cap-batch"), "person.json");
    const rented = batch(at.world, "by-a-person", ["stool"], [stage("shape", { placement: "rented" })], {
      workers: { fake: rentable() },
    });
    writeFileSync(file, JSON.stringify(rented));
    const queued = coreCli(at.world, "queue", "add", file);
    assert.equal(queued.code, 0, queued.stderr);

    assert.equal((await runAs({}, "batch", "stop", "by-a-person", "--reason", "a person looks first")).code, 0);
    const resumed = await runAs({ FLEET_TASK: "kettle-builder" }, "batch", "resume", "by-a-person");
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(warningOf(resumed.stdout), WARNING);

    const redo = await runAs(
      { FLEET_TASK: "kettle-builder" },
      "review",
      "redo",
      "stool",
      "r1",
      "shape",
      ...(await shown("asset", "stool")),
      "--comment",
      "again",
      ...SAID,
    );
    const route = await fetch(`${base}/p/demo/api/stage-reviews`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-task": "kettle-builder" },
      body: JSON.stringify({ asset: "stool", round: "r1", stage: "shape", decision: "redo", comment: "again" }),
    });
    assert.equal(route.status, 200);
    assert.equal(redo.code, 0, redo.stderr);
    assert.match(warningOf(redo.stdout), WARNING);
    assert.equal(warningOf(await route.text()), warningOf(redo.stdout));
  });

  test("estimate pick and estimate redo answer as the estimate route does", async () => {
    assert.deepEqual(
      await runAsJson("estimate", "pick", "kettle", "r1", "2"),
      await (await fetch(`${base}/p/demo/api/estimate?asset=kettle&round=r1&design=2`)).json(),
    );
    assert.deepEqual(
      await runAsJson("estimate", "redo", "kettle", "preview"),
      await (await fetch(`${base}/p/demo/api/estimate?asset=kettle&stage=preview`)).json(),
    );
  });

  const runAsJson = async (...args: string[]) => {
    const done = await runAs({}, ...args);
    assert.equal(done.code, 0, done.stderr);
    return JSON.parse(done.stdout);
  };
});

describe("run only this stage and stop after shape do on the command line what the routes do", () => {
  const cli = side();
  const app = side();
  let base: string;
  let server: ChildProcess | undefined;
  const POST_PROCESS = [
    stage("concept"),
    stage("shape", { needs: ["concept"] }),
    stage("retopo", { needs: ["shape"] }),
    stage("rig", { needs: ["retopo"] }),
  ];
  const startedOn = (at: Side) =>
    readFileSync(at.world.workerLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; asset: string; stage: string })
      .filter((note) => note.event === "start")
      .map((note) => `${note.asset}/${note.stage}`);

  before(async () => {
    for (const at of [cli, app]) {
      mkdirSync(join(at.world.store, "_pipeline"), { recursive: true });
      writeFileSync(join(at.world.store, "_pipeline", "store.json"), JSON.stringify({ version: 2 }));
      assert.equal(addBatch(at.world, batch(at.world, "props-1", ["lantern", "kettle"], POST_PROCESS)).code, 0);
      writeFileSync(at.config, JSON.stringify({ projects: [{ id: "demo", store: at.world.store }] }));
    }
    ({ base, server } = await serve(app));
  });

  after(() => server?.kill());

  test("stop after shape, run only retopo of one asset, then release the batch", async () => {
    assert.deepEqual(
      json(cli, "batch", "stop-after", "props-1", "shape"),
      await post(`${base}/p/demo/api/batches/stop-after`, { batch: "props-1", stage: "shape" }),
    );
    for (const at of [cli, app]) {
      json(at, "batch", "run", "--all");
      assert.deepEqual(startedOn(at).sort(), ["kettle/concept", "kettle/shape", "lantern/concept", "lantern/shape"]);
    }

    assert.deepEqual(
      json(cli, "batch", "only", "lantern", "retopo"),
      await post(`${base}/p/demo/api/stages/only`, { asset: "lantern", stage: "retopo" }),
    );
    for (const at of [cli, app]) {
      json(at, "batch", "run", "--all");
      assert.deepEqual(startedOn(at).slice(4), ["lantern/retopo"]);
    }

    const refused = run(cli, "batch", "only", "kettle", "rig");
    assert.equal(refused.code, 1);
    assert.match((JSON.parse(refused.stderr) as { error: string }).error, /retopo/);

    assert.deepEqual(
      json(cli, "batch", "resume", "props-1"),
      await post(`${base}/p/demo/api/batches/resume`, { batch: "props-1" }),
    );
    for (const at of [cli, app]) {
      json(at, "batch", "run", "--all");
      assert.deepEqual(startedOn(at).slice(5).sort(), ["kettle/retopo", "kettle/rig", "lantern/rig"]);
    }
  });
});

describe("batch rerun queues a stage again with the edits it is given", () => {
  test("each --set is a JSON value, else text, sent to the rerun route as the edited params", async () => {
    const routes = ROUTES as Record<string, unknown>;
    const real = routes["POST /api/stages/rerun"];
    const sent: unknown[] = [];
    routes["POST /api/stages/rerun"] = (_scope: unknown, body: unknown) => sent.push(body);
    try {
      await COMMANDS["batch rerun"]?.run({
        args: ["kettle", "concept", "r1"],
        values: { json: true, help: false, check: false, "confirm-empty": false, set: ["seed=8", "style=matte"] },
        scope: () => ({}) as Scope,
      });
    } finally {
      routes["POST /api/stages/rerun"] = real;
    }
    assert.deepEqual(sent, [{ asset: "kettle", stage: "concept", round: "r1", params: { seed: 8, style: "matte" } }]);
  });
});
