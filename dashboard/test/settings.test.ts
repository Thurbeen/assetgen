import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { startDashboard } from "./dashboard-server.ts";

const SECRET = "s3cret-for-tests";
const KEY = "rp-fake-key-for-tests";

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

function fakeSecretTool(root: string): string {
  const tool = join(root, "secret-tool");
  writeFileSync(
    tool,
    `#!/bin/sh
{ printf 'argv'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >> '${join(root, "argv.log")}'
case "$1" in
  store) cat > '${join(root, "key")}';;
  lookup) cat '${join(root, "key")}' 2>/dev/null || exit 1;;
  clear) rm -f '${join(root, "key")}';;
  *) exit 2;;
esac
`,
  );
  chmodSync(tool, 0o755);
  return tool;
}

async function serve(config: string, env: Record<string, string>) {
  const running = await startDashboard(["--config", config], { env: { PATH: process.env.PATH ?? "", ...env } });
  return { base: running.base, server: running.server, output: () => running.output.join("") };
}

function fakeProvider(): Promise<{ url: string; asked: string[]; server: Server }> {
  const asked: string[] = [];
  const server = createHttpServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    const ok = req.headers.authorization === `Bearer ${KEY}`;
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        ok
          ? req.url?.startsWith("/v2/catalog")
            ? []
            : {
                pods: [{ id: "pod-1", name: "someone-elses" }],
                pagination: { nextCursor: null, hasNextPage: false },
                secrets: [],
              }
          : { error: "unauthorized" },
      ),
    );
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v2`, asked, server }),
    ),
  );
}

type State = {
  configFile: string;
  roots: { freeBytes?: number }[];
  rental: Record<string, unknown>;
};

describe("the Settings page's server", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let output: () => string;
  let provider: Awaited<ReturnType<typeof fakeProvider>>;
  let config: string;

  const read = async (path = "/p/lantern/api/settings") => (await fetch(`${base}${path}`)).json() as Promise<State>;
  const post = (path: string, body: unknown, headers: Record<string, string> = { "x-thurcast-secret": SECRET }) =>
    fetch(`${base}/p/lantern/api/settings/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-fleet": "1", origin: base, ...headers },
      body: JSON.stringify(body),
    });
  const argv = () => (existsSync(join(root, "argv.log")) ? readFileSync(join(root, "argv.log"), "utf8") : "");
  const settingsFile = () => join(root, "lantern-store", "_pipeline", "settings.json");

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-"));
    provider = await fakeProvider();
    for (const asset of ["moss-lamp", "iron-gate"]) writeJson(join(root, "lantern-store", asset, "manifest.json"), {});
    writeJson(settingsFile(), { version: 2, rentals: { ceiling: 12, baseUrl: provider.url } });
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [
        { id: "lantern", name: "Lantern", store: join(root, "lantern-store") },
        { id: "ghost", name: "Ghost", store: join(root, "no-such-store") },
      ],
      fleet: {
        command: ["true"],
        access: { secret_file: join(root, "secret") },
        audit: join(root, "audit.jsonl"),
        actions_per_minute: 1000,
      },
    });
    ({ base, server, output } = await serve(config, {
      THURCAST_SECRET_TOOL: fakeSecretTool(root),
      RUNPOD_API_KEY: "env-key-that-is-not-the-keychains",
    }));
  });

  after(() => {
    server.kill();
    provider.server.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("the page is served at the project's settings path", async () => {
    assert.equal((await fetch(`${base}/p/lantern/settings`)).status, 200);
  });

  test("the storage roots list every project with its path, existence, free space and asset folders", async () => {
    const { configFile, roots } = await read();
    assert.equal(configFile, config);
    assert.equal(roots.length, 2);
    assert.deepEqual(
      { ...roots[0], freeBytes: typeof roots[0].freeBytes },
      {
        id: "lantern",
        title: "Lantern",
        profile: null,
        store: join(root, "lantern-store"),
        exists: true,
        freeBytes: "number",
        assets: 2,
        pictures: [],
        bulk: null,
        bulkExists: false,
      },
    );
    assert.deepEqual(roots[1], {
      id: "ghost",
      title: "Ghost",
      profile: null,
      store: join(root, "no-such-store"),
      exists: false,
      assets: 0,
      pictures: [],
      bulk: null,
      bulkExists: false,
    });
  });

  test("rentals start off, no key is stored, and the ceiling comes from the settings file", async () => {
    const { rental } = await read();
    assert.deepEqual(rental, {
      provider: "RunPod",
      keychain: "absent",
      enabled: false,
      ceiling: 12,
      canAct: true,
    });
  });

  test("an action without the identity or the page's header is refused and touches nothing", async () => {
    assert.equal((await post("rental-key", { key: KEY }, {})).status, 401);
    assert.equal((await post("rental-key", { key: KEY }, { "x-thurcast-secret": "wrong" })).status, 401);
    assert.equal((await post("rentals", { enabled: true }, {})).status, 401);
    const noHeader = await fetch(`${base}/p/lantern/api/settings/rental-key`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-secret": SECRET },
      body: JSON.stringify({ key: KEY }),
    });
    assert.equal(noHeader.status, 403);
    assert.doesNotMatch(argv(), /\[(store|clear)\]/);
    assert.equal((await read()).rental.keychain, "absent");
  });

  test("Test with no key stored says so and calls no provider", async () => {
    const res = await post("rental-test", {});
    assert.equal(res.status, 409);
    assert.equal(provider.asked.length, 0);
  });

  test("a key is stored in the keychain through stdin, and the key is never shown, logged or audited", async () => {
    assert.equal((await post("rental-key", { key: KEY })).status, 200);
    assert.equal(argv().includes(KEY), false);
    assert.equal(readFileSync(join(root, "key"), "utf8"), KEY);
    const state = JSON.stringify(await read());
    assert.equal(state.includes(KEY), false);
    assert.equal((await read()).rental.keychain, "stored");
    assert.equal(readFileSync(join(root, "audit.jsonl"), "utf8").includes(KEY), false);
    assert.equal(output().includes(KEY), false);
    assert.match(readFileSync(join(root, "audit.jsonl"), "utf8"), /"action":"rental-key"/);
  });

  test("an empty key is refused", async () => {
    assert.equal((await post("rental-key", { key: "  " })).status, 400);
    assert.equal((await post("rental-key", {})).status, 400);
  });

  test("Test only reads, with the stored key on the settings file's base URL", async () => {
    const res = await post("rental-test", {});
    assert.equal(res.status, 200);
    assert.deepEqual(
      [...provider.asked].sort(),
      ["/v2/account/secrets?name=thurcast", "/v2/catalog/gpus", "/v2/pods?limit=1"].map(
        (path) => `GET ${path} Bearer ${KEY}`,
      ),
    );
    assert.equal(JSON.stringify(await res.json()).includes(KEY), false);
  });

  test("turning rentals on writes rentals.enabled and keeps the other settings; turning them off does too", async () => {
    assert.equal((await post("rentals", { enabled: true })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(settingsFile(), "utf8")), {
      version: 2,
      rentals: { ceiling: 12, baseUrl: provider.url, enabled: true },
    });
    assert.equal((await read()).rental.enabled, true);
    assert.equal((await post("rentals", { enabled: false })).status, 200);
    assert.equal((await read()).rental.enabled, false);
    assert.equal((await post("rentals", { enabled: "yes" })).status, 400);
  });

  test("removing the key clears it from the keychain", async () => {
    assert.equal((await post("rental-key/remove", {})).status, 200);
    assert.equal((await read()).rental.keychain, "absent");
    assert.match(argv(), /\[clear\] \[service\] \[thurcast\] \[kind\] \[rental\] \[provider\] \[runpod\]/);
  });

  test("a project of another id does not change this project's store", async () => {
    const res = await fetch(`${base}/p/ghost/api/settings/rentals`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-thurcast-fleet": "1",
        "x-thurcast-secret": SECRET,
        origin: base,
      },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 409);
    assert.equal(existsSync(join(root, "no-such-store")), false);
  });
});

describe("the Settings page with no identity configured", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-open-"));
    mkdirSync(join(root, "store"));
    const config = join(root, "dashboard.json");
    writeJson(config, { title: "Fixture", store: join(root, "store") });
    ({ base, server } = await serve(config, { THURCAST_SECRET_TOOL: fakeSecretTool(root) }));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the actions answer 403 and the state says they are disabled", async () => {
    const state = (await (await fetch(`${base}/p/default/api/settings`)).json()) as { rental: { canAct: boolean } };
    assert.equal(state.rental.canAct, false);
    const res = await fetch(`${base}/p/default/api/settings/rentals`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 403);
    assert.equal(existsSync(join(root, "store", "_pipeline", "settings.json")), false);
  });
});

describe("a slow or missing keychain", () => {
  let root: string;
  let server: ChildProcess;
  let base: string;
  let missingBase: string;
  let missingServer: ChildProcess;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-slow-"));
    mkdirSync(join(root, "store"));
    const config = join(root, "dashboard.json");
    writeJson(config, { title: "Fixture", store: join(root, "store") });
    const slow = join(root, "secret-tool");
    writeFileSync(slow, "#!/bin/sh\nsleep 5\nexit 1\n");
    chmodSync(slow, 0o755);
    ({ base, server } = await serve(config, { THURCAST_SECRET_TOOL: slow }));
    ({ base: missingBase, server: missingServer } = await serve(config, {
      THURCAST_SECRET_TOOL: join(root, "no-such-tool"),
    }));
  });

  after(() => {
    server.kill();
    missingServer.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("a keychain that does not answer delays no other route and is reported unknown", async () => {
    const pending = fetch(`${base}/api/settings`);
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    assert.equal((await fetch(`${base}/api/projects`)).status, 200);
    assert.ok(Date.now() - started < 1000);
    const state = (await (await pending).json()) as State;
    assert.equal(state.rental.keychain, "unknown");
  });

  test("a machine without secret-tool reports the keychain unavailable", async () => {
    const state = (await (await fetch(`${missingBase}/api/settings`)).json()) as State;
    assert.equal(state.rental.keychain, "unavailable");
  });
});

describe("a keychain lookup that answers after the key was removed", () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  const keychain = async () =>
    ((await (await fetch(`${base}/api/settings`)).json()) as { rental: { keychain: string } }).rental.keychain;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-late-"));
    mkdirSync(join(root, "store"));
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeFileSync(join(root, "key"), KEY);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      store: join(root, "store"),
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    const tool = join(root, "secret-tool");
    writeFileSync(
      tool,
      `#!/bin/sh
case "$1" in
  lookup) key=$(cat '${join(root, "key")}' 2>/dev/null) || exit 1; sleep 0.4; printf '%s' "$key";;
  clear) rm -f '${join(root, "key")}';;
  *) exit 2;;
esac
`,
    );
    chmodSync(tool, 0o755);
    ({ base, server } = await serve(config, { THURCAST_SECRET_TOOL: tool }));
  });

  after(() => {
    server.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("does not bring back the removed key's status", async () => {
    assert.equal(await keychain(), "stored");
    assert.equal(await keychain(), "stored");
    const removed = await fetch(`${base}/api/settings/rental-key/remove`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-thurcast-fleet": "1",
        "x-thurcast-secret": SECRET,
        origin: base,
      },
      body: "{}",
    });
    assert.equal(removed.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 600));

    assert.equal(await keychain(), "absent");
  });
});
