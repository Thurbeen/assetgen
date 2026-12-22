import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterOf, adapters, registerAdapter } from "../../src/rental/registry.ts";
import { RUNPOD_ADAPTER } from "../../src/rental/runpod.ts";
import { FAKE_ADAPTER } from "./fake-adapter.ts";
import { CONTRACT_GPU, providerContract } from "./provider-contract.ts";
import { startProvider } from "./support.ts";

providerContract("runpod", async (t) => {
  const fake = await startProvider(t, {
    prices: { [CONTRACT_GPU.id]: { secure: CONTRACT_GPU.secure, community: CONTRACT_GPU.community } },
  });
  return { adapter: RUNPOD_ADAPTER, baseUrl: fake.url };
});

providerContract("fake", async () => ({ adapter: FAKE_ADAPTER, baseUrl: FAKE_ADAPTER.baseUrl }));

test("RunPod is the one adapter registered, and a registered adapter is found by its id", () => {
  assert.deepEqual(
    adapters().map((adapter) => adapter.id),
    ["runpod"],
  );
  registerAdapter(FAKE_ADAPTER);
  assert.equal(adapterOf("fake"), FAKE_ADAPTER);
});
