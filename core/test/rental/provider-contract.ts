import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { type Adapter, type Provider, ProviderError } from "../../src/rental/provider.ts";

export const CONTRACT_GPU = { id: "NVIDIA GeForce RTX 4090", vramMib: 24 * 1024, secure: 0.89, community: 0.5 };
export const CONTRACT_KEY = "test-key";

export type ContractTarget = { adapter: Adapter; baseUrl: string };

const request = {
  name: "contract-instance",
  image: "ghcr.io/example/shape:1",
  gpuType: CONTRACT_GPU.id,
  gpuCount: 1,
  port: 8188,
  stopAt: new Date(Date.now() + 3_600_000).toISOString(),
};

async function untilRunning(provider: Provider, id: string) {
  for (;;) {
    const instance = await provider.getInstance(id);
    if (instance?.status === "running") return instance;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function providerContract(name: string, start: (t: TestContext) => Promise<ContractTarget>) {
  const connect = async (t: TestContext, apiKey = CONTRACT_KEY) => {
    const { adapter, baseUrl } = await start(t);
    return adapter.create({ baseUrl, apiKey });
  };

  test(`${name}: its name is its registered id`, async (t) => {
    const { adapter, baseUrl } = await start(t);
    assert.equal(adapter.create({ baseUrl, apiKey: CONTRACT_KEY }).name, adapter.id);
  });

  test(`${name}: an instance is created, found, listed, reaches running with an endpoint and is deleted twice without error`, async (t) => {
    const provider = await connect(t);
    const created = await provider.createInstance(request);
    assert.equal(created.name, request.name);
    assert.equal(Date.parse(created.stopAt ?? ""), Date.parse(request.stopAt));
    const running = await untilRunning(provider, created.id);
    assert.match(running.endpoints[request.port] ?? "", /^https?:\/\//);
    assert.ok((await provider.listInstances()).some((instance) => instance.id === created.id));
    await provider.deleteInstance(created.id);
    await provider.deleteInstance(created.id);
    assert.equal(await provider.getInstance(created.id), undefined);
  });

  test(`${name}: an unknown instance is undefined`, async (t) => {
    assert.equal(await (await connect(t)).getInstance("no-such-instance"), undefined);
  });

  test(`${name}: a GPU type is priced per cloud`, async (t) => {
    const provider = await connect(t);
    assert.equal(await provider.priceOf(CONTRACT_GPU.id, "SECURE"), CONTRACT_GPU.secure);
    assert.equal(await provider.priceOf(CONTRACT_GPU.id, "COMMUNITY"), CONTRACT_GPU.community);
  });

  test(`${name}: gpuTypes lists the types with at least the VRAM asked for`, async (t) => {
    const provider = await connect(t);
    assert.deepEqual(await provider.gpuTypes(CONTRACT_GPU.vramMib), [
      { id: CONTRACT_GPU.id, vramMib: CONTRACT_GPU.vramMib },
    ]);
    assert.deepEqual(await provider.gpuTypes(CONTRACT_GPU.vramMib + 1), []);
  });

  test(`${name}: verify accepts a good key and creates nothing`, async (t) => {
    const provider = await connect(t);
    assert.equal(typeof (await provider.verify()), "string");
    assert.deepEqual(await provider.listInstances(), []);
  });

  test(`${name}: verify refuses a wrong key with a provider error`, async (t) => {
    await assert.rejects((await connect(t, "wrong-key")).verify(), ProviderError);
  });
}
