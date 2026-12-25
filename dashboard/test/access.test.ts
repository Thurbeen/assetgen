import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { caller, identityOf } from "../src/access.ts";
import { startDashboard } from "./dashboard-server.ts";

const SECRET = "s3cret-for-tests";
const LOGIN = "someone@example.test";
const APP_TOKEN = "launch-token-for-tests";

const writeJson = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data));

describe("who may act", () => {
  const control = { logins: [LOGIN], secretFile: undefined, actionsPerMinute: 20 };
  const request = (remoteAddress: string, headers: Record<string, string>) =>
    ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;
  const login = (name: string) => ({ "tailscale-user-login": name });

  test("a tailnet login is trusted only on a loopback connection, where tailscale serve connects from", () => {
    assert.equal(caller(request("127.0.0.1", login(LOGIN)), control), LOGIN);
    assert.equal(caller(request("100.64.0.7", login(LOGIN)), control), undefined);
    assert.equal(caller(request("127.0.0.1", login("stranger@example.test")), control), undefined);
  });

  test("the desktop app's launch token acts as the app, and only that token", () => {
    const withToken = (secret: string) => request("127.0.0.1", { "x-thurcast-secret": secret });
    const app = { ...control, appToken: APP_TOKEN };
    assert.equal(caller(withToken(APP_TOKEN), app), "app");
    assert.equal(caller(withToken("another-token"), app), undefined);
    assert.equal(caller(withToken(APP_TOKEN), control), undefined);
    assert.equal(identityOf(app), "app-or-tailnet");
  });

  test("the secret header of the previous release is still accepted", () => {
    const old = request("127.0.0.1", { "x-assetsmith-secret": APP_TOKEN });
    assert.equal(caller(old, { ...control, appToken: APP_TOKEN }), "app");
  });
});

describe("an action on the page", () => {
  let root: string;
  let servers: ChildProcess[] = [];

  const start = async (name: string, fleet: Record<string, unknown>) => {
    const store = join(root, name);
    mkdirSync(store);
    const config = join(root, `${name}.json`);
    writeJson(config, { title: "Fixture", fleet: { access: { secret_file: join(root, "secret") }, ...fleet } });
    const { base, server } = await startDashboard(["--config", config, "--store", store]);
    servers.push(server);
    return (headers: Record<string, string>) =>
      fetch(`${base}/api/settings/rentals`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ enabled: false }),
      });
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), "thurcast-access-"));
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
  });

  after(() => {
    for (const server of servers) server.kill();
    servers = [];
    rmSync(root, { recursive: true, force: true });
  });

  test("needs the page's own header, the same origin and a known identity, and is written to the audit file", async () => {
    const audit = join(root, "audit.jsonl");
    const act = await start("orchard", {
      access: { secret_file: join(root, "secret"), tailnet_logins: [LOGIN] },
      audit,
      actions_per_minute: 1000,
    });
    const page = { "x-thurcast-fleet": "1" };
    const secret = { "x-thurcast-secret": SECRET };
    assert.equal((await act(secret)).status, 403, "no page header");
    assert.equal((await act({ ...page, ...secret, origin: "https://evil.test" })).status, 403, "another site");
    assert.equal((await act(page)).status, 401, "no identity");
    assert.equal((await act({ ...page, "x-thurcast-secret": "wrong" })).status, 401, "a wrong secret");
    assert.equal((await act({ ...page, "tailscale-user-login": "stranger@example.test" })).status, 401, "a stranger");
    assert.equal((await act({ "x-assetsmith-fleet": "1" })).status, 401, "the previous release's page header");
    assert.equal((await act({ ...page, ...secret })).status, 200);
    assert.equal((await act({ ...page, "tailscale-user-login": LOGIN })).status, 200);
    const written = readFileSync(audit, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { who: string; action: string; code: number });
    assert.deepEqual(
      written.map(({ who, action, code }) => [who, action, code]),
      [
        ["secret", "rentals", 0],
        [LOGIN, "rentals", 0],
      ],
    );
  });

  test("past actions_per_minute it answers 429", async () => {
    const act = await start("meadow", { actions_per_minute: 1 });
    const known = { "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET };
    assert.equal((await act(known)).status, 200);
    assert.equal((await act(known)).status, 429);
  });
});
