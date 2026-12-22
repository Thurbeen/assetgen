import type { Adapter } from "./provider.ts";
import { RUNPOD_ADAPTER } from "./runpod.ts";

const ADAPTERS = new Map<string, Adapter>([[RUNPOD_ADAPTER.id, RUNPOD_ADAPTER]]);

export const registerAdapter = (adapter: Adapter) => void ADAPTERS.set(adapter.id, adapter);

export const adapterOf = (id: string): Adapter | undefined => ADAPTERS.get(id);

export const adapters = (): Adapter[] => [...ADAPTERS.values()];
