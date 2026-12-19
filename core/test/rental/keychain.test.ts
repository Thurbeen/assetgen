import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearRentalKey, lookupRentalKey, SECRET_TOOL_VARIABLE, storeRentalKey } from "../../src/rental/keychain.ts";
import { providerFor, RUNPOD_API_KEY_VARIABLE } from "../../src/rental/settings.ts";

const KEY = "rp-fake-key-for-tests";

function fakeSecretTool(t: { after: (cleanup: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "assetgen-secret-tool-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = join(root, "secret-tool");
  writeFileSync(
    tool,
    `#!/bin/sh
{ printf 'argv'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; } >> '${join(root, "argv.log")}'
case "$1" in
  store) cat > '${join(root, "stdin.log")}'; cp '${join(root, "stdin.log")}' '${join(root, "key")}';;
  lookup) cat '${join(root, "key")}' 2>/dev/null || exit 1;;
  clear) rm -f '${join(root, "key")}';;
  *) exit 2;;
esac
`,
  );
  chmodSync(tool, 0o755);
  const read = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "");
  return { env: { [SECRET_TOOL_VARIABLE]: tool }, argv: () => read("argv.log"), stdin: () => read("stdin.log") };
}

test("a key is stored through secret-tool's stdin, never its arguments, and read back", (t) => {
  const tool = fakeSecretTool(t);
  storeRentalKey(KEY, tool.env);
  assert.equal(tool.stdin(), KEY);
  assert.equal(
    tool.argv(),
    "argv [store] [--label] [assetgen rental key] [service] [assetgen] [kind] [rental] [provider] [runpod]\n",
  );
  assert.equal(lookupRentalKey(tool.env), KEY);
  assert.equal(tool.argv().includes(KEY), false);
});

test("clearing the key removes it", (t) => {
  const tool = fakeSecretTool(t);
  storeRentalKey(KEY, tool.env);
  clearRentalKey(tool.env);
  assert.equal(lookupRentalKey(tool.env), undefined);
  assert.match(tool.argv(), /\[clear\] \[service\] \[assetgen\] \[kind\] \[rental\] \[provider\] \[runpod\]/);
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
