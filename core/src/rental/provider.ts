import type { Cloud } from "./schema.ts";

export type InstanceStatus = "starting" | "running" | "stopped" | "failed" | "deleted";

export type Instance = {
  id: string;
  name: string;
  status: InstanceStatus;
  pricePerHour: number;
  createdAt: string;
  stopAt: string | null;
  endpoints: Record<number, string>;
};

export type InstanceRequest = {
  name: string;
  image: string;
  gpuType: string;
  gpuCount: number;
  port: number;
  stopAt: string;
  command?: string[];
  minRamGb?: number;
  minCuda?: string;
  diskGb?: number;
  cloud?: Cloud;
  volume?: { id: string; path: string };
  env?: Record<string, string>;
};

export class ProviderError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
  }
}

export class OutOfStock extends ProviderError {}

export type GpuOffer = { id: string; vramMib: number };

export interface ProviderSecrets {
  create(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  reference(name: string): string;
}

export interface Provider {
  readonly name: string;
  readonly secrets?: ProviderSecrets;
  createInstance(request: InstanceRequest): Promise<Instance>;
  getInstance(id: string): Promise<Instance | undefined>;
  listInstances(): Promise<Instance[]>;
  deleteInstance(id: string): Promise<void>;
  priceOf(gpuType: string, cloud: Cloud): Promise<number>;
  gpuTypes(minVramMib: number): Promise<GpuOffer[]>;
  verify(): Promise<string>;
}

export type ProviderOptions = { baseUrl: string; apiKey: string; fetch?: typeof fetch };

export type Adapter = {
  id: string;
  label: string;
  baseUrl: string;
  keyVariable?: string;
  create(options: ProviderOptions): Provider;
};
