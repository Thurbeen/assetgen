import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { creations, fakeKeychain, startProvider } from "../../core/test/rental/support.ts";
import { startDashboard } from "./dashboard-server.ts";

const SECRET = "s3cret-for-tests";
const SPARE_KEY = "spare-test-key";
const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Rental = {
  enabled: boolean;
  ceiling: number | null;
  providers: { id: string; label: string }[];
  order: string[];
  accounts: { id: string; provider: string; label: string; enabled: boolean; key: string; spent: number }[];
};

async function world(t: TestContext, { keychainAnswers = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "thurcast-rental-settings-"));
  const env: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "" };
  const keychain = fakeKeychain(t, env);
  if (!keychainAnswers) env["THURCAST_SECRET_TOOL"] = join(tmpdir(), "no-such-secret-tool");
  const first = await startProvider(t);
  const spare = await startProvider(t, {}, SPARE_KEY);
  const store = join(root, "lantern-store");
  const settingsFile = join(store, "_pipeline", "settings.json");
  writeJson(join(store, "moss-lamp", "manifest.json"), {});
  writeJson(settingsFile, { version: 2, rentals: { ceiling: 12, agentCap: 0, baseUrl: first.url } });
  writeFileSync(join(root, "secret"), `${SECRET}\n`);
  const config = join(root, "dashboard.json");
  writeJson(config, {
    title: "Fixture",
    projects: [{ id: "lantern", name: "Lantern", store }],
    fleet: {
      command: ["true"],
      access: { secret_file: join(root, "secret") },
      audit: join(root, "audit.jsonl"),
      actions_per_minute: 1000,
    },
  });
  const running = await startDashboard(["--config", config], { env: env as Record<string, string> });
  const server: ChildProcess = running.server;
  t.after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const base = running.base;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/p/lantern/api/settings/${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-thurcast-fleet": "1",
        "x-thurcast-secret": SECRET,
        origin: base,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const rental = async () => (await (await fetch(`${base}/p/lantern/api/settings/rental`)).json()) as Rental;
  const run = (input: string, args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args, "--config", config, "--json"], { env, input, encoding: "utf8" });
  const cli = Object.assign((...args: string[]) => run("", args), {
    withInput: (input: string, ...args: string[]) => run(input, args),
  });
  const settings = () => JSON.parse(readFileSync(settingsFile, "utf8"));
  return { keychain, first, spare, post, rental, cli, settings };
}

test("a second account of the same provider is added, keyed and tested: one keychain entry, one accounts entry, nothing rented", async (t) => {
  const { keychain, first, spare, post, rental, settings } = await world(t);

  const added = await post("rental/accounts", { id: "spare", provider: "runpod", label: "Spare", baseUrl: spare.url });
  assert.equal(added.status, 200, await added.text());
  const keyed = await post("rental/accounts/spare/key", { key: SPARE_KEY });
  assert.equal(keyed.status, 200, await keyed.text());
  const tested = await post("rental/accounts/spare/test", {});
  assert.equal(tested.status, 200, await tested.text());

  assert.equal(keychain.entries().length, 1);
  assert.match(keychain.entries()[0] ?? "", /kind-rental-account-provider-runpod-account-spare$/);
  const written = settings();
  assert.equal(written.version, 3);
  assert.deepEqual(
    written.rentals.accounts.map((account: { id: string; provider: string }) => [account.id, account.provider]),
    [
      ["runpod", "runpod"],
      ["spare", "runpod"],
    ],
  );
  assert.equal(written.rentals.enabled, undefined);
  assert.equal(written.rentals.ceiling, 12);
  assert.equal(written.rentals.agentCap, 0);
  assert.deepEqual(creations(await spare.state()), []);
  assert.deepEqual(creations(await first.state()), []);
  const state = await rental();
  assert.equal(state.enabled, false);
  assert.deepEqual(
    state.accounts.map(({ id, key }) => [id, key]),
    [
      ["runpod", "absent"],
      ["spare", "stored"],
    ],
  );
  assert.deepEqual(
    state.providers.map((provider) => provider.id),
    ["runpod"],
  );
});

test("a wrong key fails the test and rents nothing", async (t) => {
  const { spare, post } = await world(t);
  await post("rental/accounts", { id: "spare", provider: "runpod", label: "Spare", baseUrl: spare.url });
  await post("rental/accounts/spare/key", { key: "not-the-key" });
  const tested = await post("rental/accounts/spare/test", {});
  assert.equal(tested.status, 502);
  assert.deepEqual(creations(await spare.state()), []);
});

test("an agent's request to turn renting on is refused and changes nothing", async (t) => {
  const { post, settings, cli } = await world(t);
  const before = settings();

  assert.equal((await post("rentals", { enabled: true }, { "x-thurcast-task": "some-task" })).status, 403);
  assert.equal((await post("rentals", { enabled: true }, { origin: "http://elsewhere.test" })).status, 403);
  const asked = cli("settings", "set", "rentals", "on");
  assert.equal(asked.status, 1, asked.stdout + asked.stderr);

  assert.deepEqual(settings(), before);
});

test("a person sets or clears the store ceiling; an agent may not, and the amount must be above 0", async (t) => {
  const { post, settings, rental } = await world(t);

  assert.equal((await post("rentals", { ceiling: 40 })).status, 200);
  assert.equal(settings().rentals.ceiling, 40);
  assert.equal((await rental()).ceiling, 40);

  assert.equal((await post("rentals", { ceiling: 60 }, { "x-thurcast-task": "some-task" })).status, 403);
  for (const bad of [0, -5, "12"]) assert.equal((await post("rentals", { ceiling: bad })).status, 400, String(bad));
  assert.equal((await post("rentals", { enabled: false, ceiling: 60 })).status, 400);
  assert.equal(settings().rentals.ceiling, 40);

  assert.equal((await post("rentals", { ceiling: null })).status, 200);
  assert.equal("ceiling" in settings().rentals, false);
  assert.equal((await rental()).ceiling, null);
});

test("the order, an account's ceiling, disabling and removing are saved; an account with no key cannot be enabled", async (t) => {
  const { spare, post, rental } = await world(t);
  await post("rental/accounts", { id: "spare", provider: "runpod", label: "Spare", baseUrl: spare.url });

  assert.equal((await post("rental/order", { order: ["spare", "runpod"] })).status, 200);
  assert.equal((await post("rental/accounts/spare/ceiling", { ceiling: 5 })).status, 200);
  assert.equal((await post("rental/accounts/spare/enable", {})).status, 409);
  await post("rental/accounts/spare/key", { key: SPARE_KEY });
  assert.equal((await post("rental/accounts/spare/enable", {})).status, 200);
  let state = await rental();
  assert.deepEqual(state.order, ["spare", "runpod"]);
  assert.deepEqual(
    state.accounts.map(({ id, enabled }) => [id, enabled]),
    [
      ["spare", true],
      ["runpod", true],
    ],
  );

  assert.equal((await post("rental/accounts/spare/remove", {})).status, 200);
  state = await rental();
  assert.deepEqual(
    state.accounts.map(({ id }) => id),
    ["runpod"],
  );
});

test("the commands list providers and accounts, add one, store its key from stdin and test it", async (t) => {
  const { keychain, spare, cli } = await world(t);

  const providers = cli("rental", "provider", "list");
  assert.equal(providers.status, 0, providers.stdout + providers.stderr);
  assert.deepEqual(
    JSON.parse(providers.stdout).map((p: { id: string }) => p.id),
    ["runpod"],
  );
  const added = cli(
    "rental",
    "account",
    "add",
    "spare",
    "--provider",
    "runpod",
    "--label",
    "Spare",
    "--base-url",
    spare.url,
  );
  assert.equal(added.status, 0, added.stderr);
  const keyed = cli.withInput(`${SPARE_KEY}\n`, "rental", "account", "key", "spare");
  assert.equal(keyed.status, 0, keyed.stderr);
  assert.equal(keychain.entries().length, 1);
  const tested = cli("rental", "account", "test", "spare");
  assert.equal(tested.status, 0, tested.stderr);
  assert.deepEqual(creations(await spare.state()), []);
  const listed = JSON.parse(cli("rental", "account", "list").stdout) as Rental;
  assert.deepEqual(
    listed.accounts.map(({ id }) => id),
    ["runpod", "spare"],
  );
  assert.equal(cli("rental", "order", "spare", "runpod").status, 0);
  assert.deepEqual((JSON.parse(cli("rental", "account", "list").stdout) as Rental).order, ["spare", "runpod"]);
});

test("the account that serves the key from before accounts cannot be removed while that key exists, so no other account inherits it", async (t) => {
  const { keychain, spare, post, rental } = await world(t);
  keychain.seed(["service", "thurcast", "kind", "rental", "provider", "runpod"], "key-from-before-accounts");
  await post("rental/accounts", { id: "spare", provider: "runpod", label: "Spare", baseUrl: spare.url });

  const removed = await post("rental/accounts/runpod/remove", {});

  assert.equal(removed.status, 409, await removed.text());
  assert.deepEqual(
    (await rental()).accounts.map(({ id, key }) => [id, key]),
    [
      ["runpod", "stored"],
      ["spare", "absent"],
    ],
  );
});

test("an account's API URL must be https, or http on this machine, and its ceiling a finite amount", async (t) => {
  const { post, rental, cli } = await world(t);
  assert.equal(
    (await post("rental/accounts", { id: "far", provider: "runpod", baseUrl: "http://elsewhere.test/v2" })).status,
    400,
  );
  assert.equal(cli("rental", "account", "add", "huge", "--provider", "runpod", "--ceiling", "Infinity").status, 2);
  assert.equal(
    (await post("rental/accounts", { id: "near", provider: "runpod", baseUrl: "https://api.example.test/v2" })).status,
    200,
  );
  assert.equal((await post("rental/accounts/%E0/test", {})).status, 404);
  assert.deepEqual(
    (await rental()).accounts.map(({ id }) => id),
    ["runpod", "near"],
  );
});

test("the account that may serve the key from before accounts cannot be removed while the keychain does not answer", async (t) => {
  const { post } = await world(t, { keychainAnswers: false });

  const removed = await post("rental/accounts/runpod/remove", {});

  assert.equal(removed.status, 409, await removed.text());
});
