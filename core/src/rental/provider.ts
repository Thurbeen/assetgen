import type { Cloud } from "./schema.ts";

export type InstanceStatus = "starting" | "running" | "stopped" | "failed" | "deleted";

export type Instance = {
  id: string;
  name: string;
  status: InstanceStatus;
  pricePerHour: number;
  createdAt: string;
  endpoints: Record<number, string>;
};

export type InstanceRequest = {
  name: string;
  image: string;
  gpuType: string;
  gpuCount: number;
  port: number;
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

export interface Provider {
  readonly name: "runpod";
  createInstance(request: InstanceRequest): Promise<Instance>;
  getInstance(id: string): Promise<Instance | undefined>;
  listInstances(): Promise<Instance[]>;
  deleteInstance(id: string): Promise<void>;
  priceOf(gpuType: string, cloud: Cloud): Promise<number>;
}
