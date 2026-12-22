import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearRentalKey, lookupRentalKey, SECRET_TOOL_VARIABLE, storeRentalKey } from "../../src/rental/keychain.ts";
import { accountKey } from "../../src/rental/accounts.ts";
import type { RentalAccount } from "../../src/rental/schema.ts";
import { providerFor, RUNPOD_API_KEY_VARIABLE } from "../../src/rental/settings.ts";
import { fakeKeychain } from "./support.ts";

const KEY = "rp-fake-key-for-tests";

function fakeSecretTool(t: { after: (cleanup: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "thurcast-secret-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = join(root, "secret-tool");
  writeFileSync(
    tool,
    `#!/bin/sh
{ printf 'argv'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >> '${join(root, "argv.log")}'
service=; previous=
for a in "$@"; do [ "$previous" = service ] && service=$a; previous=$a; done
case "$1" in
  store) cat > '${join(root, "stdin.log")}'; cp '${join(root, "stdin.log")}' "${join(root, "key-")}$service";;
  lookup) cat "${join(root, "key-")}$service" 2>/dev/null || exit 1;;
  clear) rm -f "${join(root, "key-")}$service";;
  *) exit 2;;
esac
`,
  );
  chmodSync(tool, 0o755);
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "");
  return {
    env: { [SECRET_TOOL_VARIABLE]: tool },
    argv: () => read("argv.log"),
    stdin: () => read("stdin.log"),
    holds: (service: string) => existsSync(join(root, `key-${service}`)),
    seed: (service: string, key: string) => writeFileSync(join(root, `key-${service}`), key),
  };
}

test("a key is stored through secret-tool's stdin, never its arguments, and read back", (t) => {
  const tool = fakeSecretTool(t);
  storeRentalKey(KEY, tool.env);
  assert.equal(tool.stdin(), KEY);
  assert.match(
    tool.argv(),
    /^argv \[store\] \[--label\] \[thurcast rental key\] \[service\] \[thurcast\] \[kind\] \[rental\] \[provider\] \[runpod\]\n/,
  );
  assert.equal(lookupRentalKey(tool.env), KEY);
  assert.equal(tool.argv().includes(KEY), false);
});

test("clearing the key removes it", (t) => {
  const tool = fakeSecretTool(t);
  storeRentalKey(KEY, tool.env);
  clearRentalKey(tool.env);
  assert.equal(lookupRentalKey(tool.env), undefined);
  assert.match(tool.argv(), /\[clear\] \[service\] \[thurcast\] \[kind\] \[rental\] \[provider\] \[runpod\]/);
});

test("a key kept under the old service name is still found", (t) => {
  const tool = fakeSecretTool(t);
  tool.seed("assetsmith", KEY);
  assert.equal(lookupRentalKey(tool.env), KEY);
});

test("the new service name is looked up before the old one", (t) => {
  const tool = fakeSecretTool(t);
  tool.seed("assetsmith", "old-key");
  tool.seed("thurcast", KEY);
  assert.equal(lookupRentalKey(tool.env), KEY);
});

test("a key is stored under the new service name only, and an old entry is left as it is", (t) => {
  const tool = fakeSecretTool(t);
  storeRentalKey(KEY, tool.env);
  assert.equal(tool.holds("thurcast"), true);
  assert.equal(tool.holds("assetsmith"), false);
  const kept = fakeSecretTool(t);
  kept.seed("assetsmith", "old-key");
  storeRentalKey(KEY, kept.env);
  assert.equal(kept.holds("assetsmith"), true);
  assert.doesNotMatch(kept.argv(), /\[store\][^\n]*\[assetsmith\]/);
});

test("clearing removes the key under both service names", (t) => {
  const tool = fakeSecretTool(t);
  tool.seed("assetsmith", KEY);
  storeRentalKey(KEY, tool.env);
  clearRentalKey(tool.env);
  assert.equal(tool.holds("thurcast"), false);
  assert.equal(tool.holds("assetsmith"), false);
});

test("a missing binary means no key", () => {
  assert.equal(lookupRentalKey({ [SECRET_TOOL_VARIABLE]: "/nonexistent/secret-tool" }), undefined);
});

test("the provider takes the environment's key first and the keychain's when the variable is unset", (t) => {
  const tool = fakeSecretTool(t);
  const rentals = { enabled: true, ceiling: 5, baseUrl: "http://127.0.0.1:1/v2" };
  assert.throws(() => providerFor(rentals, tool.env), /RUNPOD_API_KEY/);
  storeRentalKey(KEY, tool.env);
  assert.equal(providerFor(rentals, tool.env).name, "runpod");
  assert.equal(tool.argv().includes(KEY), false);
  const asked = tool.argv();
  assert.equal(providerFor(rentals, { ...tool.env, [RUNPOD_API_KEY_VARIABLE]: "from-env" }).name, "runpod");
  assert.equal(tool.argv(), asked);
});

test("each account has its own entry; only the first RunPod account reads RUNPOD_API_KEY and the entry from before accounts", (t) => {
  const env: NodeJS.ProcessEnv = {};
  const keychain = fakeKeychain(t, env);
  keychain.seed(["service", "thurcast", "kind", "rental", "provider", "runpod"], "from-before-accounts");
  keychain.seed(
    ["service", "thurcast-test", "kind", "rental-account", "provider", "runpod", "account", "spare"],
    "spare-key",
  );
  const rentals = {
    accounts: [
      { id: "main", provider: "runpod", label: "Main", enabled: true },
      { id: "spare", provider: "runpod", label: "Spare", enabled: true },
      { id: "third", provider: "runpod", label: "Third", enabled: true },
    ],
    order: ["third", "spare", "main"],
  };
  const [main, spare, third] = rentals.accounts as [RentalAccount, RentalAccount, RentalAccount];

  assert.equal(accountKey(main, rentals, env), "from-before-accounts");
  assert.equal(accountKey(spare, rentals, env), "spare-key");
  assert.equal(accountKey(third, rentals, env), undefined);
  assert.equal(accountKey(main, rentals, { ...env, [RUNPOD_API_KEY_VARIABLE]: "from-env" }), "from-env");
  assert.equal(accountKey(spare, rentals, { ...env, [RUNPOD_API_KEY_VARIABLE]: "from-env" }), "spare-key");
});
