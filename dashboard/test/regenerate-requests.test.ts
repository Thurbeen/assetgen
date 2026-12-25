import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { batch, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, fileOf, lines, refusal } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import {
  type Planned,
  type Regenerated,
  type Request,
  PICTURE,
  made,
  doing,
  only,
  queuedIn,
  regenerate,
} from "./regenerate-support.ts";

describe("a request recorded in the interface", () => {
  const SECRET = "secret-for-regenerate-tests";

  async function withThePage(t: TestContext) {
    const at = made();
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    const secret = join(tempDir("regenerate-secret"), "secret");
    writeFileSync(secret, SECRET);
    writeFileSync(
      at.config,
      JSON.stringify({ ...config, fleet: { command: ["fleet"], access: { secret_file: secret } } }),
    );
    const { server, base } = await startDashboard(["--config", at.config], { env: at.world.env });
    t.after(() => server.kill());
    const page = `${base}/p/demo/api/regenerate`;
    const post = async (body: unknown, more: Record<string, string> = { Origin: base }, path = "") => {
      const headers = {
        "Content-Type": "application/json",
        "X-Thurcast-Fleet": "1",
        "X-Thurcast-Secret": SECRET,
        Connection: "close",
      };
      const response = await fetch(`${page}${path}`, {
        method: "POST",
        headers: { ...headers, ...more },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const read = async <Report>(path: string) =>
      (await (await fetch(`${page}${path}`, { headers: { Connection: "close" } })).json()) as Report;
    return { at, post, read };
  }

  test("the person's request runs nothing, status lists it, and an agent answers it once", async (t) => {
    const { at, post, read } = await withThePage(t);
    const asked = { mode: "agent", assets: ["lantern"], comment: "the glass looks flat", from: "shape", version: 1 };
    const refused = await post(asked, {});
    assert.equal(refused.status, 403);
    assert.match(String(refused.body.error), /^only a person .*$/);
    assert.deepEqual((await read<{ requests: Request[] }>("/requests")).requests, []);

    const recorded = await post(asked);
    assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
    const { id } = only((await read<{ requests: Request[] }>("/requests")).requests);
    assert.equal(queuedIn(at).length, 1);
    assert.match(
      lines(at, "status"),
      new RegExp(`the glass looks flat[\\s\\S]*thurcast asset regenerate --request ${id}`),
    );
    assert.match(lines(at, "asset", "requests"), new RegExp(`${id}.*lantern.*the glass looks flat`));

    assert.match(refusal(at, "asset", "regenerate", "--request", id).error, /nothing would differ/);
    assert.match(refusal(at, "asset", "regenerate", "anvil", "--request", id, "--new-seed").error, /--request/);
    const done = regenerate(at, "--request", id, "--set", "shape.resolution=1024");
    assert.equal(done.comment, "the glass looks flat");
    assert.deepEqual(doing(only(done.assets))[0], ["picture", "kept"]);
    const { requests } = await read<{ requests: Request[] }>("/requests");
    assert.deepEqual([requests[0]?.state, requests[0]?.batches], ["done", done.batches.map(({ batch: name }) => name)]);
    assert.doesNotMatch(lines(at, "status"), /--request/);
    assert.match(refusal(at, "asset", "regenerate", "--request", id, "--new-seed").error, /is done/);
  });

  test("a request is dismissed with a reason, and an unknown one is refused", async (t) => {
    const { at, post } = await withThePage(t);
    const { body } = await post({ mode: "agent", assets: ["lantern"], comment: "flat" });
    const { id } = body.request as Request;
    assert.match(refusal(at, "asset", "request-dismiss", id).error, /--reason/);
    answer(at, "asset", "request-dismiss", id, "--reason", "said twice");
    assert.deepEqual(answer<{ requests: Request[] }>(at, "asset", "requests").requests, []);
    assert.match(refusal(at, "asset", "request-dismiss", "request-9", "--reason", "x").error, /no request request-9/);
    assert.equal((await post({ mode: "agent", assets: ["anvil"], comment: "flat" })).status, 409);
    assert.equal((await post({ mode: "agent", assets: ["lantern"], comment: " " })).status, 400);
    assert.equal((await post({ mode: "all", assets: ["lantern"], comment: "x" })).status, 400);
  });

  test("a person withdraws a request on the page, and an agent cannot", async (t) => {
    const { at, post, read } = await withThePage(t);
    const { body } = await post({ mode: "agent", assets: ["lantern"], comment: "flat" });
    const { id } = body.request as Request;
    const refused = await post({ id }, {}, "/dismiss");
    assert.equal(refused.status, 403);
    assert.match(String(refused.body.error), /^only a person /);
    assert.equal((await post({ id }, undefined, "/dismiss")).status, 200);
    const { requests } = await read<{ requests: (Request & { reason: string })[] }>("/requests");
    assert.equal(requests[0]?.state, "dismissed");
    assert.match(requests[0]?.reason ?? "", /^withdrawn by .+ on the page$/);
    assert.equal(queuedIn(at).length, 1);
    assert.equal((await post({ id }, undefined, "/dismiss")).status, 409);
    assert.equal((await post({}, undefined, "/dismiss")).status, 400);
  });

  test("a start that names a batch plans that batch alone, and refuses one that cannot start", async (t) => {
    const { at, post } = await withThePage(t);
    for (const [name, asset, ...more] of [
      ["pots-1", "teapot"],
      ["cups-1", "mug"],
      ["jars-1", "jar", "--hold"],
    ] as [string, string, ...string[]][]) {
      const work = batch(at.world, name, [asset], [stage("picture", { params: { seed: 1 } })]);
      answer(at, "batch", "add", fileOf(`${name}.json`, work), ...more);
    }
    const start = (body: object) => post(body, undefined, "/../runs/start");
    const planned = async (body: object) =>
      ((await start({ dry_run: true, ...body })).body as { stages: { assets: string[] }[] }).stages
        .flatMap(({ assets }) => assets)
        .sort();
    assert.deepEqual(await planned({}), ["mug", "teapot"]);
    assert.deepEqual(await planned({ batch: "pots-1" }), ["teapot"]);
    for (const [name, status] of [
      ["jars-1", 409],
      ["--store", 409],
      ["", 400],
      [7, 400],
    ])
      assert.equal((await start({ batch: name })).status, status, `batch ${name}`);
    assert.deepEqual(
      queuedIn(at).flatMap(({ name, state }) => (state === "done" ? [name] : [])),
      ["props-1"],
    );
  });

  test("the page queues another seed or typed settings at once, and reads the plan with the recorded settings", async (t) => {
    const { at, post, read } = await withThePage(t);
    type Plan = Omit<Regenerated, "assets"> & {
      assets: (Planned & { steps: { settings: Record<string, unknown> }[] })[];
    };
    const plan = await read<Plan>("/plan?assets=lantern");
    assert.deepEqual(plan.assets[0]?.steps[0]?.settings, PICTURE);
    assert.deepEqual(doing(only(plan.assets)), [
      ["picture", "runs"],
      ["shape", "runs"],
    ]);
    assert.equal(queuedIn(at).length, 1);
    const seeded = await post({ mode: "new-seed", assets: ["lantern"], comment: "again" });
    assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
    const typed = { shape: { resolution: 1024 } };
    const settings = await post({ mode: "settings", assets: ["lantern"], comment: "coarser", settings: typed });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    assert.equal(queuedIn(at).length, 3);
    assert.equal((await post({ mode: "new-seed", assets: ["lantern"], comment: "x" }, {})).status, 403);
  });
});
