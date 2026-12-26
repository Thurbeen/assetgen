import type { Batch } from "./schema.ts";

export const ALL_LOCAL = Symbol("every batch that runs on this computer");

export type WhichBatches = string | typeof ALL_LOCAL;

export const rentsAMachine = ({ stages }: Batch): boolean => stages.some(({ placement }) => placement === "rented");

export const isAskedFor = (batch: Batch, which: WhichBatches): boolean =>
  which === ALL_LOCAL ? !rentsAMachine(batch) : batch.name === which;
