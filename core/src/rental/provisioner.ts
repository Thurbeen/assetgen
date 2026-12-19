import { setTimeout as sleep } from "node:timers/promises";
import { own } from "../runner/files.ts";
import type { StagePlan } from "../runner/plan.ts";
import { ensureStoreId, storeIdOf } from "../runner/queue.ts";
import type { Batch, BatchState } from "../runner/schema.ts";
import { JobFailure, type Transferred } from "../runner/transport.ts";
import { overCeiling, projectedSeconds, usd } from "./budget.ts";
import { billedSeconds, costOf, costOfSeconds, readInstance, readInstances, spent, writeInstance } from "./ledger.ts";
import type { RunnerEvent } from "../runner/schema.ts";
import { type Instance, type Provider, ProviderError } from "./provider.ts";
import type { GpuSample, RentalInstance, RentalSettings, RentalSpec } from "./schema.ts";
import {
  idleWindowMs,
  missingSetting,
  pollMs,
  providerFor,
  readSettings,
  RentalRefusal,
  startTimeoutMs,
} from "./settings.ts";
import { openFindingWhenUnder, sampledSeconds, writeBatchRecord } from "./utilisation.ts";

export type RentedGroup = { batch: Batch; worker: string; spec: RentalSpec; stages: string[] };

export type RentalOutcome = {
  batch: string;
  worker: string;
  outcome: "drained" | "refused" | "interrupted";
  reason?: string;
  instance?: string;
  jobs: number;
  remaining: number;
  billed_seconds?: number;
  cost?: number;
};

export type Placed = { url: string; pollMs: number | undefined } | { held: string };

export type Swept = { name: string; id: string; reason: string };

type InstanceEnd = NonNullable<RentalInstance["ended"]>;

type Session = {
  group: RentedGroup;
  record: RentalInstance;
  id: string;
  url: string;
  given: AbortController;
  idleSince?: number;
  ceilingTimer?: NodeJS.Timeout;
  ceilingReason?: string;
};

const IDLE_CHECK_MS = 50;
const WORKER_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_CLOUD = "SECURE";
const NOT_A_NAME_CHARACTER = /[^A-Za-z0-9._+-]/g;

export function rentedGroupOf(batch: Batch, stageName: string): RentedGroup | undefined {
  const definition = batch.stages.find((stage) => stage.stage === stageName);
  if (definition?.placement !== "rented") return undefined;
  const spec = own(batch.workers, definition.worker)?.rental;
  if (!spec) return undefined;
  const stages = batch.stages
    .filter((stage) => stage.placement === "rented" && stage.worker === definition.worker)
    .map((stage) => stage.stage);
  return { batch, worker: definition.worker, spec, stages };
}

export const rentedGroupsOf = (batch: Batch): RentedGroup[] => {
  const groups = new Map<string, RentedGroup>();
  for (const { stage } of batch.stages) {
    const group = rentedGroupOf(batch, stage);
    if (group) groups.set(group.worker, group);
  }
  return [...groups.values()];
};

export const plansOfGroup = (group: RentedGroup, plans: StagePlan[]): StagePlan[] =>
  plans.filter((plan) => plan.batch === group.batch && group.stages.includes(plan.stage));

function isFedBy(batch: Batch, earlier: string, stageName: string): boolean {
  const needs = batch.stages.find((stage) => stage.stage === stageName)?.needs ?? [];
  return needs.includes(earlier) || needs.some((need) => isFedBy(batch, earlier, need));
}

const willBeQueued = (plan: StagePlan): boolean => plan.kind === "waiting" && !plan.blockedByFailure;

function addTransfers(record: RentalInstance, transferred: Transferred) {
  const transfers = record.transfers ?? { files: 0, bytes: 0, retries: 0 };
  record.transfers = {
    files: transfers.files + transferred.files,
    bytes: transfers.bytes + transferred.bytes,
    retries: transfers.retries + transferred.retries,
  };
}

const idOf = (group: RentedGroup) => `${group.batch.name}/${group.worker}`;

const instancePrefix = (storeId: string) => `assetsmith-${storeId}-`;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MS_PER_HOUR = 3_600_000;

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(WORKER_PROBE_TIMEOUT_MS) });
    return true;
  } catch {
    return false;
  }
}

export type RentalsOptions = {
  store: string;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
  publish?: (event: RunnerEvent) => Promise<void>;
};

const stateOf = (record: RentalInstance) =>
  record.deleted_at !== null
    ? "deleted"
    : record.running_at !== null
      ? "running"
      : record.id !== null
        ? "starting"
        : "requested";

export function openRentals({ store, env, warn, publish: publishNow }: RentalsOptions) {
  let published = Promise.resolve();
  const publish = (event: RunnerEvent) => {
    if (publishNow)
      published = published
        .then(() => publishNow(event))
        .catch((error: unknown) => warn(`a rental event was not published: ${(error as Error).message}`));
  };
  const rentals: RentalSettings = readSettings(store).rentals ?? {};
  const sessions = new Map<string, Session>();
  const endedIn = new Map<string, string>();
  const releasedRecords = new Map<string, RentalInstance>();
  const outcomes = new Map<string, Omit<RentalOutcome, "remaining">>();
  let provider: Provider | undefined;
  let troubled = false;
  let stopping = false;
  let renting: Promise<Placed> | undefined;
  const releasing = new Set<Promise<void>>();

  const theProvider = (): Provider => (provider ??= providerFor(rentals, env));

  const rentalEvent = (subject: string, batch: string, state: string, data: object): RunnerEvent => ({
    type: `assetsmith.rental.${state}`,
    subject,
    key: [subject, state, new Date().toISOString(), process.hrtime.bigint()].join("/"),
    correlation: batch,
    data: { batch, state, ...data, spent: spent(store, Date.now()), ceiling: rentals.ceiling ?? 0 },
  });

  const save = (record: RentalInstance) => {
    writeInstance(store, record);
    publish(
      rentalEvent(record.name, record.batch, stateOf(record), {
        worker: record.worker,
        stages: record.stages,
        pod_id: record.id,
        gpu_type: record.gpu_type,
        gpu_count: record.gpu_count,
        price_per_hour: record.price_per_hour,
        cost: costOf(record, Date.now()),
        jobs: record.jobs,
        ...(record.ended === undefined ? {} : { ended: record.ended }),
      }),
    );
  };

  const trouble = (message: string) => {
    troubled = true;
    warn(message);
  };

  function account(record: RentalInstance) {
    const batch = writeBatchRecord(store, record.batch, Date.now());
    openFindingWhenUnder(store, batch, rentals.minComputeShare, { round: record.round, stages: record.stages });
  }

  function closeNow(record: RentalInstance, ended: InstanceEnd) {
    save({ ...record, deleted_at: new Date().toISOString(), ended });
    account(record);
  }

  function close(record: RentalInstance, ended: InstanceEnd, deletedAt = new Date().toISOString()) {
    const onDisk = readInstance(store, record.name);
    record.deleted_at = onDisk?.deleted_at ?? deletedAt;
    record.ended = onDisk?.deleted_at ? (onDisk.ended ?? ended) : ended;
    save(record);
    account(record);
  }

  async function deleteByName(name: string): Promise<number> {
    const named = (await theProvider().listInstances()).filter(
      (instance) => instance.name === name && instance.status !== "deleted",
    );
    for (const instance of named) await theProvider().deleteInstance(instance.id);
    return named.length;
  }

  async function remove(record: RentalInstance, ended: InstanceEnd): Promise<boolean> {
    try {
      if (record.id === null) await deleteByName(record.name);
      else await theProvider().deleteInstance(record.id);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      trouble(
        `the rented instance ${record.name} (${record.id ?? "no id yet"}) could not be deleted: ${error.message}. It may still be billed: run assetsmith rentals watchdog`,
      );
      return false;
    }
    close(record, ended);
    return true;
  }

  function note(
    group: RentedGroup,
    outcome: RentalOutcome["outcome"],
    record: RentalInstance | undefined,
    reason?: string,
  ) {
    const now = Date.now();
    const before = outcomes.get(idOf(group));
    outcomes.set(idOf(group), {
      batch: group.batch.name,
      worker: group.worker,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ...(record?.id ? { instance: record.id } : {}),
      jobs: (before?.jobs ?? 0) + (record?.jobs ?? 0),
      ...(record || before?.cost !== undefined
        ? {
            billed_seconds: (before?.billed_seconds ?? 0) + (record ? billedSeconds(record, now) : 0),
            cost: (before?.cost ?? 0) + (record ? costOf(record, now) : 0),
          }
        : {}),
    });
  }

  function refused(group: RentedGroup, reason: string, record?: RentalInstance): Placed {
    endedIn.set(idOf(group), reason);
    if (!record)
      publish(
        rentalEvent(idOf(group), group.batch.name, "refused", {
          worker: group.worker,
          stages: group.stages,
          gpu_type: group.spec.gpu_type,
          reason,
        }),
      );
    note(group, "refused", record, reason);
    return { held: reason };
  }

  async function deleteAndNote(session: Session, ended: InstanceEnd, reason?: string) {
    await remove(session.record, ended);
    note(
      session.group,
      ended === "drained" ? "drained" : ended === "interrupted" || ended === "stopped" ? "interrupted" : "refused",
      session.record,
      reason,
    );
  }

  function release(session: Session, ended: InstanceEnd, reason?: string): Promise<void> {
    if (sessions.get(idOf(session.group)) !== session) return Promise.resolve();
    sessions.delete(idOf(session.group));
    releasedRecords.set(idOf(session.group), session.record);
    clearTimeout(session.ceilingTimer);
    const released = deleteAndNote(session, ended, reason);
    releasing.add(released);
    return released.finally(() => releasing.delete(released));
  }

  function deleteAtTheCeiling(session: Session) {
    const ceiling = rentals.ceiling ?? 0;
    const price = session.record.price_per_hour;
    const leftMs = price === 0 ? Infinity : ((ceiling - spent(store, Date.now())) / price) * MS_PER_HOUR;
    if (leftMs > MAX_TIMER_MS) return;
    session.ceilingTimer = setTimeout(
      () => {
        const reason = `rentals.ceiling ${usd(ceiling)} was reached: the instance ${session.id} was deleted, with any job it was running`;
        session.ceilingReason = reason;
        endedIn.set(idOf(session.group), reason);
        session.given.abort();
        void release(session, "budget", reason).catch((error: unknown) =>
          trouble(`the instance ${session.id} was not deleted at the ceiling: ${(error as Error).message}`),
        );
      },
      Math.max(leftMs, 0),
    );
  }

  async function untilTheWorkerAnswers(
    instance: Instance,
    port: number,
    probePath: string,
  ): Promise<{ url: string } | { problem: string; ended: InstanceEnd }> {
    const deadline = Date.now() + startTimeoutMs(rentals);
    for (;;) {
      if (stopping) return { problem: "the runner was stopped", ended: "stopped" };
      if (spent(store, Date.now()) >= (rentals.ceiling ?? 0))
        return {
          problem: `rentals.ceiling ${usd(rentals.ceiling ?? 0)} was reached while the instance ${instance.id} was starting: it was deleted`,
          ended: "budget",
        };
      const now = await theProvider()
        .getInstance(instance.id)
        .catch((error: unknown) => (error instanceof ProviderError ? instance : Promise.reject(error)));
      if (!now || ["stopped", "failed", "deleted"].includes(now.status))
        return {
          problem: `the instance ${instance.id} ended as ${now?.status ?? "deleted"} before its worker answered`,
          ended: "interrupted",
        };
      const url = now.endpoints[port];
      if (now.status === "running" && url !== undefined && (await answers(`${url}${probePath}`))) return { url };
      if (Date.now() >= deadline)
        return {
          problem: `the instance ${instance.id} did not start within ${rentals.startTimeoutSeconds ?? startTimeoutMs(rentals) / 1000} s`,
          ended: "start-timeout",
        };
      await sleep(pollMs(rentals));
    }
  }

  async function rent(group: RentedGroup, jobs: number, probePath: string): Promise<Placed> {
    const { spec } = group;
    const count = spec.gpu_count ?? 1;
    let pricePerHour: number;
    try {
      pricePerHour = (await theProvider().priceOf(spec.gpu_type, spec.cloud ?? DEFAULT_CLOUD)) * count;
    } catch (error) {
      if (error instanceof RentalRefusal || error instanceof ProviderError)
        return refused(group, `no instance was created: ${error.message}`);
      throw error;
    }
    const seconds = projectedSeconds(spec, jobs);
    const over = overCeiling({
      ceiling: rentals.ceiling ?? 0,
      spent: spent(store, Date.now()),
      projected: costOfSeconds(pricePerHour, seconds),
    });
    if (over) return refused(group, `no instance was created: ${over}; ${jobs} jobs remain`);

    const record: RentalInstance = {
      version: 2,
      name: `${instancePrefix(ensureStoreId(store))}${group.batch.name}-${group.worker.replace(NOT_A_NAME_CHARACTER, "-")}-${Date.now().toString(36)}`,
      provider: theProvider().name,
      id: null,
      batch: group.batch.name,
      round: group.batch.round,
      worker: group.worker,
      stages: group.stages,
      gpu_type: spec.gpu_type,
      gpu_count: count,
      price_per_hour: pricePerHour,
      projected_seconds: seconds,
      created_at: new Date().toISOString(),
      running_at: null,
      deleted_at: null,
      jobs: 0,
      sampled: { model_load: 0, compute: 0, waiting: 0 },
      transfers: { files: 0, bytes: 0, retries: 0 },
    };
    save(record);
    if (stopping) {
      close(record, "stopped", record.created_at);
      return refused(group, "the runner was stopped", record);
    }
    let instance: Instance;
    try {
      instance = await theProvider().createInstance({
        name: record.name,
        image: spec.image,
        gpuType: spec.gpu_type,
        gpuCount: count,
        port: spec.port,
        ...(spec.disk_gb === undefined ? {} : { diskGb: spec.disk_gb }),
        ...(spec.cloud === undefined ? {} : { cloud: spec.cloud }),
        ...(spec.volume === undefined ? {} : { volume: spec.volume }),
        ...(spec.env === undefined ? {} : { env: spec.env }),
      });
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      const left = await deleteByName(record.name).catch((failure: unknown) =>
        failure instanceof ProviderError ? undefined : Promise.reject(failure),
      );
      if (left === undefined)
        trouble(
          `the creation of ${record.name} failed and the provider could not be asked whether it exists: run assetsmith rentals watchdog`,
        );
      else close(record, "refused", left === 0 ? record.created_at : undefined);
      return refused(group, `no instance was created: ${error.message}`, record);
    }
    record.id = instance.id;
    if (instance.pricePerHour > 0) record.price_per_hour = instance.pricePerHour;
    save(record);
    if (stopping) {
      await remove(record, "stopped");
      return refused(group, "the runner was stopped", record);
    }

    const started = await untilTheWorkerAnswers(instance, spec.port, probePath);
    if ("problem" in started) {
      await remove(record, started.ended);
      return refused(group, started.problem, record);
    }
    record.running_at = new Date().toISOString();
    save(record);
    const session: Session = { group, record, id: instance.id, url: started.url, given: new AbortController() };
    sessions.set(idOf(group), session);
    releasedRecords.delete(idOf(group));
    deleteAtTheCeiling(session);
    return { url: started.url, pollMs: spec.poll_ms };
  }

  return {
    get troubled() {
      return troubled;
    },

    isLive: (group: RentedGroup) => sessions.has(idOf(group)),

    hasOpenRecords: (): boolean => readInstances(store).some((record) => record.deleted_at === null),

    deferredStages(group: RentedGroup, plans: StagePlan[]): Map<string, string> {
      const deferred = new Map<string, string>();
      if (sessions.has(idOf(group)) || endedIn.has(idOf(group))) return deferred;
      const ofGroup = plansOfGroup(group, plans);
      const kindOf = new Map(ofGroup.map((plan) => [`${plan.asset}/${plan.stage}`, plan.kind]));
      for (const waiting of group.stages) {
        const rentedBefore = group.stages.filter((earlier) => isFedBy(group.batch, earlier, waiting));
        const waitsOnOthersOnly = (plan: StagePlan) =>
          plan.stage === waiting &&
          willBeQueued(plan) &&
          rentedBefore.every((earlier) => kindOf.get(`${plan.asset}/${earlier}`) === "done");
        const notQueued = ofGroup.filter(waitsOnOthersOnly).length;
        if (notQueued === 0) continue;
        const fedByLocalWorkOnly = group.batch.stages.every(
          (other) =>
            group.stages.includes(other.stage) ||
            other.placement !== "rented" ||
            !isFedBy(group.batch, other.stage, waiting),
        );
        const holdsBack = (stage: string) => stage === waiting || (fedByLocalWorkOnly && !rentedBefore.includes(stage));
        for (const stage of group.stages.filter((stage) => holdsBack(stage) && !deferred.has(stage)))
          deferred.set(
            stage,
            stage === waiting
              ? `no instance is rented for ${stage} until the whole batch is queued: ${notQueued} of its jobs wait on their inputs`
              : `no instance is rented for ${stage} until ${waiting} is queued too, so one instance runs both: ${notQueued} of its jobs wait on their inputs`,
          );
      }
      return deferred;
    },

    async onTheInstance<Result>(group: RentedGroup, run: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
      const session = sessions.get(idOf(group));
      const ended = endedIn.get(idOf(group));
      if (!session && ended !== undefined) throw new JobFailure(ended);
      if (!session) return run(new AbortController().signal);
      try {
        return await run(session.given.signal);
      } catch (error) {
        if (session.ceilingReason === undefined) throw error;
        throw new JobFailure(session.ceilingReason);
      }
    },

    async place(group: RentedGroup, plans: StagePlan[], held: ReadonlySet<string>, jobKey: string): Promise<Placed> {
      if (stopping) return { held: "the runner was stopped" };
      const ended = endedIn.get(idOf(group));
      if (ended !== undefined) return { held: ended };
      const session = sessions.get(idOf(group));
      const ofGroup = plansOfGroup(group, plans);
      if (session) {
        const over = overCeiling({
          ceiling: rentals.ceiling ?? 0,
          spent: spent(store, Date.now()),
          projected: costOfSeconds(session.record.price_per_hour, group.spec.seconds_per_job),
        });
        if (!over) return { url: session.url, pollMs: group.spec.poll_ms };
        const reason = `the instance ${session.id} was deleted before the next job: ${over}`;
        await release(session, "budget", reason);
        endedIn.set(idOf(group), reason);
        return { held: reason };
      }
      const jobs = ofGroup.filter(
        (plan) => willBeQueued(plan) || (plan.kind === "runnable" && !held.has(plan.key)),
      ).length;
      renting = rent(group, jobs, `/jobs/${jobKey}`);
      return renting;
    },

    observe(group: RentedGroup, samples: GpuSample[], transferred: Transferred) {
      const session = sessions.get(idOf(group));
      if (!session) return;
      const sampled = sampledSeconds(samples);
      session.record.jobs += 1;
      for (const part of ["model_load", "compute", "waiting"] as const) session.record.sampled[part] += sampled[part];
      addTransfers(session.record, transferred);
      save(session.record);
    },

    transferFailed(group: RentedGroup, transferred: Transferred) {
      if (transferred.files + transferred.retries === 0) return;
      const session = sessions.get(idOf(group));
      const record = session?.record ?? releasedRecords.get(idOf(group));
      if (!record) return;
      addTransfers(record, transferred);
      if (session) save(record);
      else writeInstance(store, record);
    },

    async lost(group: RentedGroup): Promise<string | undefined> {
      const session = sessions.get(idOf(group));
      if (!session) return undefined;
      const instance = await theProvider()
        .getInstance(session.id)
        .catch((error: unknown) => (error instanceof ProviderError ? ("unreachable" as const) : Promise.reject(error)));
      if (session.ceilingReason !== undefined) return session.ceilingReason;
      const status = instance === "unreachable" ? "the provider cannot be reached" : (instance?.status ?? "deleted");
      if (status === "running" && (await answers(session.url))) return undefined;
      const reason = `the rented instance ${session.id} was interrupted (${status === "running" ? "its worker stopped answering" : status}); the next run rents again and repeats only the job it was running`;
      await release(session, "interrupted", reason);
      endedIn.set(idOf(group), reason);
      return reason;
    },

    async settle(plans: StagePlan[], held: ReadonlySet<string>) {
      for (const session of [...sessions.values()]) {
        const queued = plansOfGroup(session.group, plans).some(
          (plan) => plan.kind === "runnable" && !held.has(plan.key),
        );
        if (queued) delete session.idleSince;
        else {
          session.idleSince ??= Date.now();
          if (Date.now() - session.idleSince >= idleWindowMs(rentals)) await release(session, "drained");
        }
      }
    },

    async idles(): Promise<boolean> {
      if (sessions.size === 0) return false;
      await sleep(IDLE_CHECK_MS);
      return true;
    },

    async closeAll(ended: "drained" | "stopped" = "drained") {
      stopping ||= ended === "stopped";
      await renting?.catch(() => undefined);
      await Promise.allSettled([...releasing]);
      const failures: unknown[] = [];
      for (const session of [...sessions.values()])
        await release(session, ended, ended === "stopped" ? "the runner was stopped" : undefined).catch(
          (error: unknown) => failures.push(error),
        );
      while (releasing.size > 0) await Promise.allSettled([...releasing]);
      await published;
      if (failures.length > 0) throw failures[0];
    },

    outcomes: (plans: StagePlan[], groups: RentedGroup[]): RentalOutcome[] =>
      groups.flatMap((group) => {
        const outcome = outcomes.get(idOf(group));
        return outcome
          ? [{ ...outcome, remaining: plansOfGroup(group, plans).filter((plan) => plan.kind !== "done").length }]
          : [];
      }),

    async sweep(
      alone: boolean,
      { mustAsk }: { mustAsk: boolean },
      batchStates: () => ReadonlyMap<string, BatchState>,
    ): Promise<Swept[]> {
      let all: Instance[];
      try {
        all = (await theProvider().listInstances()).filter((instance) => instance.status !== "deleted");
      } catch (error) {
        if (!(error instanceof RentalRefusal) && !(error instanceof ProviderError)) throw error;
        const open = readInstances(store).filter((record) => record.deleted_at === null).length;
        if (open > 0)
          trouble(
            `${open} rented instances have no deletion on record and the provider was not asked about them: ${error.message}`,
          );
        else if (mustAsk && missingSetting(rentals) === undefined)
          trouble(`the provider was not asked which instances exist: ${error.message}`);
        return [];
      }
      const records = readInstances(store);
      const states = batchStates();
      const open = records.filter((record) => record.deleted_at === null);
      const storeId = storeIdOf(store);
      const ours = (name: string) =>
        (storeId !== undefined && name.startsWith(instancePrefix(storeId))) ||
        open.some((record) => record.name === name);
      const swept: Swept[] = [];
      const maxSeconds = rentals.maxInstanceSeconds;
      for (const instance of all.filter(({ name }) => ours(name))) {
        const record = records.find((known) => known.name === instance.name);
        const age = (Date.now() - Date.parse(record?.created_at ?? instance.createdAt)) / 1000;
        const reason = alone
          ? "no runner is working on the store, so the batch that created it is over"
          : !record
            ? "no record names it"
            : record.deleted_at !== null
              ? "its record says it was deleted"
              : states.get(record.batch) !== "running"
                ? `its batch ${record.batch} is not running`
                : maxSeconds !== undefined && age > maxSeconds
                  ? `it is older than rentals.maxInstanceSeconds (${maxSeconds} s)`
                  : undefined;
        if (reason === undefined) continue;
        try {
          await theProvider().deleteInstance(instance.id);
        } catch (error) {
          if (!(error instanceof ProviderError)) throw error;
          trouble(`the rented instance ${instance.name} (${instance.id}) could not be deleted: ${error.message}`);
          continue;
        }
        swept.push({ name: instance.name, id: instance.id, reason });
        if (record) closeNow({ ...record, id: record.id ?? instance.id }, "watchdog");
      }
      if (alone)
        for (const record of open)
          if (!all.some((instance) => instance.name === record.name))
            close(record, "watchdog", record.id === null ? record.created_at : undefined);
      return swept;
    },
  };
}

export type Rentals = ReturnType<typeof openRentals>;

export type RentalStatus = {
  enabled: boolean;
  ceiling: number | null;
  spent: number;
  remaining: number | null;
  missing: string | null;
  open: { name: string; id: string | null; batch: string; created_at: string }[];
};

export function rentalStatus(store: string): RentalStatus {
  const rentals = readSettings(store).rentals;
  const now = Date.now();
  const total = spent(store, now);
  return {
    enabled: rentals?.enabled === true,
    ceiling: rentals?.ceiling ?? null,
    spent: total,
    remaining: rentals?.ceiling === undefined ? null : Math.max(0, rentals.ceiling - total),
    missing: missingSetting(rentals) ?? null,
    open: readInstances(store)
      .filter((record) => record.deleted_at === null)
      .map(({ name, id, batch, created_at }) => ({ name, id, batch, created_at })),
  };
}

export const rentalStatusLines = (status: RentalStatus): string[] => [
  status.missing ??
    `rentals are enabled: ${usd(status.spent)} spent of ${usd(status.ceiling ?? 0)}, ${usd(status.remaining ?? 0)} remains`,
  ...(status.missing ? [`${usd(status.spent)} spent so far`] : []),
  ...status.open.map(
    (record) =>
      `not deleted on record: ${record.name} (${record.id ?? "no id"}), batch ${record.batch}, created ${record.created_at}`,
  ),
];
