import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parse } from "./contract.ts";
import { writeJsonAtomic } from "./runner/files.ts";
import { lock } from "./runner/lock.ts";
import { PIPELINE } from "./runner/pipeline-folder.ts";
import { Refusal } from "./runner/queue.ts";
import { type RegenerateRequest, RegenerateRequests } from "./schema/regenerate.ts";
import { readJson } from "./store.ts";

export const REQUESTS_FILE = `${PIPELINE}/regenerate-requests.json`;

export function readRequests(store: string): RegenerateRequest[] {
  const path = join(store, REQUESTS_FILE);
  return existsSync(path) ? parse(RegenerateRequests, readJson(path), path).requests : [];
}

const lockNameOf = (store: string) =>
  `thurcast-requests-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

export async function changingRequests<Result>(store: string, change: () => Result | Promise<Result>): Promise<Result> {
  const held = await lock(lockNameOf(store), `process ${process.pid}`);
  try {
    return await change();
  } finally {
    await held.release();
  }
}

function save(store: string, requests: RegenerateRequest[]) {
  const document = { version: 1, requests } satisfies RegenerateRequests;
  writeJsonAtomic(join(store, REQUESTS_FILE), parse(RegenerateRequests, document, REQUESTS_FILE));
}

export type NewRequest = Pick<RegenerateRequest, "assets" | "comment" | "from" | "version" | "asked_by">;

export const recordRequest = (store: string, asked: NewRequest): Promise<RegenerateRequest> =>
  changingRequests(store, () => {
    const requests = readRequests(store);
    const request: RegenerateRequest = {
      id: `request-${requests.length + 1}`,
      ...asked,
      asked_at: new Date().toISOString(),
      state: "open",
      batches: [],
    };
    save(store, [...requests, request]);
    return request;
  });

export function openRequest(store: string, id: string): RegenerateRequest {
  const requests = readRequests(store);
  const found = requests.find((request) => request.id === id);
  const open = requests.filter(({ state }) => state === "open").map((request) => request.id);
  if (!found) throw new Refusal(`no request ${id}: ${open.length ? `open are ${open.join(", ")}` : "none is open"}`);
  if (found.state !== "open") throw new Refusal(`${id} is ${found.state}: only an open request is answered`);
  return found;
}

export function closeRequest(
  store: string,
  id: string,
  how: { state: "done"; batches: string[] } | { state: "dismissed"; reason: string },
): RegenerateRequest {
  const closed: RegenerateRequest = { ...openRequest(store, id), ...how };
  save(
    store,
    readRequests(store).map((request) => (request.id === id ? closed : request)),
  );
  return closed;
}
