import {
  type Adapter,
  type Instance,
  type Provider,
  ProviderError,
  type ProviderOptions,
} from "../../src/rental/provider.ts";
import { CONTRACT_GPU, CONTRACT_KEY } from "./provider-contract.ts";

export function fakeProvider(options: ProviderOptions): Provider {
  const instances = new Map<string, Instance>();
  let next = 0;
  const authorized = async () => {
    if (options.apiKey !== CONTRACT_KEY) throw new ProviderError("the fake refuses the key", 401);
  };
  return {
    name: "fake",
    async createInstance(request) {
      await authorized();
      const id = `fake-${++next}`;
      const instance: Instance = {
        id,
        name: request.name,
        status: "running",
        pricePerHour: CONTRACT_GPU.secure * request.gpuCount,
        createdAt: new Date().toISOString(),
        stopAt: request.stopAt,
        endpoints: { [request.port]: `${options.baseUrl}/instances/${id}` },
      };
      instances.set(id, instance);
      return instance;
    },
    async getInstance(id) {
      await authorized();
      return instances.get(id);
    },
    async listInstances() {
      await authorized();
      return [...instances.values()];
    },
    async deleteInstance(id) {
      await authorized();
      instances.delete(id);
    },
    async priceOf(gpuType, cloud) {
      await authorized();
      if (gpuType !== CONTRACT_GPU.id) throw new ProviderError(`no GPU type ${gpuType}`, 404);
      return cloud === "COMMUNITY" ? CONTRACT_GPU.community : CONTRACT_GPU.secure;
    },
    async gpuTypes(minVramMib) {
      await authorized();
      return CONTRACT_GPU.vramMib >= minVramMib ? [{ id: CONTRACT_GPU.id, vramMib: CONTRACT_GPU.vramMib }] : [];
    },
    async verify() {
      await authorized();
      return "the fake accepted the key";
    },
  };
}

export const FAKE_ADAPTER: Adapter = {
  id: "fake",
  label: "Fake",
  baseUrl: "http://fake.invalid",
  create: fakeProvider,
};
