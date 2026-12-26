import { setTimeout as sleep } from "node:timers/promises";
import { own } from "../runner/files.ts";
import type { StagePlan } from "../runner/plan.ts";
import { ensureStoreId, storeIdOf } from "../runner/queue.ts";
import type { Batch, BatchState } from "../runner/schema.ts";
import { JobFailure, type Transferred } from "../runner/transport.ts";
import { batchLimitName, fallbacksOf, gpuChoicesOf, overCeiling, projectedSeconds, usd } from "./budget.ts";
import { atLeastAsBefore } from "../estimate.ts";
import { askToRent, giveBack, settle, type Starter, UNKNOWN_STARTER } from "./allowance.ts";
import { accountKey, accountOfRecord, accountsOf, orderedAccounts } from "./accounts.ts";
import {
  billedSeconds,
  costOf,
  costOfSeconds,
  readInstance,
  readInstances,
  spent,
  spentByGroup,
  spentIn,
  writeInstance,
} from "./ledger.ts";
import type { RunnerEvent } from "../runner/schema.ts";
import { type Instance, OutOfStock, type Provider, ProviderError } from "./provider.ts";
import { lookupSecret } from "./keychain.ts";
import { missingSecret } from "./secrets.ts";
import type { GpuSample, RentalAccount, RentalInstance, RentalSettings, RentalSpec, RentalWait } from "./schema.ts";
import {
  agentCapOf,
  connect,
  gpuRetryMs,
  gpuWaitSeconds,
  idleWindowMs,
  maxInstanceSeconds,
  missingSetting,
  pollMs,
  providerOf,
  readSettings,
  RentalRefusal,
  startTimeoutMs,
} from "./settings.ts";
import { openFindingWhenUnder, sampledSeconds, writeBatchRecord } from "./utilisation.ts";
import { clearWait, isAskedToStop, stopIsHonoured, writeWait } from "./waiting.ts";

export type RentedGroup = { batch: Batch; worker: string; spec: RentalSpec; stages: string[]; account?: string };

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
  account: RentalAccount;
  record: RentalInstance;
  id: string;
  url: string;
  given: AbortController;
  idleSince?: number;
  limitTimer?: NodeJS.Timeout;
  limitReason?: string;
};

const PROVIDER_CLOCK_AHEAD_MS = 5_000;
const INTERRUPTING = new Set<InstanceEnd>(["interrupted", "stopped", "max-age"]);

type Ceiling = { name: string; ceiling: number; spent: () => number };

const IDLE_CHECK_MS = 50;
const WAIT_CHECK_MS = 250;
const DELETE_ATTEMPTS = 4;
const DELETE_RETRY_PAUSE_MS = 500;
const STOPPED_WAITING = "the wait was stopped";
const WORKER_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_CLOUD = "SECURE";
const NOT_A_NAME_CHARACTER = /[^A-Za-z0-9._+-]/g;
const NOT_A_SECRET_CHARACTER = /[^A-Za-z0-9._-]/g;
const MASK = "***";

export function rentedGroupOf(batch: Batch, stageName: string): RentedGroup | undefined {
  const definition = batch.stages.find((stage) => stage.stage === stageName);
  if (definition?.placement !== "rented") return undefined;
  const spec = own(batch.workers, definition.worker)?.rental;
  if (!spec) return undefined;
  const stages = batch.stages
    .filter((stage) => stage.placement === "rented" && stage.worker === definition.worker)
    .map((stage) => stage.stage);
  const account = batch.stages.find(
    (stage) => stage.placement === "rented" && stage.worker === definition.worker && stage.account !== undefined,
  )?.account;
  return { batch, worker: definition.worker, spec, stages, ...(account === undefined ? {} : { account }) };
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
  const seconds = (transfers.seconds ?? 0) + transferred.seconds;
  record.transfers = {
    files: transfers.files + transferred.files,
    bytes: transfers.bytes + transferred.bytes,
    retries: transfers.retries + transferred.retries,
    seconds,
  };
}

const TOO_MANY_REQUESTS = 429;
const ACCOUNT_REFUSALS = [401, 402, 403];
const refusesTheAccount = (error: ProviderError | RentalRefusal) =>
  error instanceof RentalRefusal || (error.status !== undefined && ACCOUNT_REFUSALS.includes(error.status));
const isAnswer = ({ status }: ProviderError) => status !== undefined && status < 500 && status !== TOO_MANY_REQUESTS;

const idOf = (group: RentedGroup) => `${group.batch.name}/${group.worker}`;

const instancePrefix = (storeId: string) => `thurcast-${storeId}-`;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MS_PER_HOUR = 3_600_000;

const isNoLaterThan = (taken: string | null, asked: string) =>
  taken !== null && Date.parse(taken) <= Date.parse(asked) + 1000;

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(WORKER_PROBE_TIMEOUT_MS) });
    return true;
  } catch {
    return false;
  }
}

const USD_ROUNDING = 1e-6;
const hasRisen = (from: number, to: number) => to - from > USD_ROUNDING;

class OverALimit extends Error {}

export type RentalsOptions = {
  store: string;
  env: NodeJS.ProcessEnv;
  warn: (message: string) => void;
  publish?: (event: RunnerEvent) => Promise<void>;
  waitForGpu?: boolean;
  startedBy?: Starter;
};

const stateOf = (record: RentalInstance) =>
  record.deleted_at !== null
    ? "deleted"
    : record.running_at !== null
      ? "running"
      : record.id !== null
        ? "starting"
        : "requested";

export function openRentals({
  store,
  env,
  warn,
  publish: publishNow,
  waitForGpu = false,
  startedBy = UNKNOWN_STARTER,
}: RentalsOptions) {
  let published = Promise.resolve();
  const publish = (event: RunnerEvent) => {
    if (publishNow)
      published = published
        .then(() => publishNow(event))
        .catch((error: unknown) => warn(`a rental event was not published: ${(error as Error).message}`));
  };
  let rentals: RentalSettings = readSettings(store).rentals ?? {};
  let mayWait = waitForGpu;
  let currentWait: RentalWait | undefined;
  const waits = new Map<string, RentalWait>();
  const sessions = new Map<string, Session>();
  const endedIn = new Map<string, string>();
  const releasedRecords = new Map<string, RentalInstance>();
  const outcomes = new Map<string, Omit<RentalOutcome, "remaining">>();
  const providers = new Map<string, Provider>();
  let troubled = false;
  let stopping = false;
  let renting: Promise<Placed> | undefined;
  const releasing = new Set<Promise<void>>();

  const accountNamed = (id: string): RentalAccount => {
    const account = accountsOf(rentals).find((each) => each.id === id);
    if (!account) throw new RentalRefusal(`no account ${id} is in rentals.accounts`);
    return account;
  };

  const providerIn = (id: string): Provider => {
    const known = providers.get(id);
    if (known) return known;
    const missing = missingSetting(rentals);
    if (missing) throw new RentalRefusal(missing);
    const provider = connect(accountNamed(id), rentals, env);
    providers.set(id, provider);
    return provider;
  };

  const accountOf = (record: RentalInstance) => accountOfRecord(record, rentals);
  const isKeyed = (id: string) => {
    const account = accountsOf(rentals).find((each) => each.id === id);
    return account !== undefined && accountKey(account, rentals, env) !== undefined;
  };
  const creators = new Map<string, Provider>();
  const providerOfRecord = (record: RentalInstance) => creators.get(record.name) ?? providerIn(accountOf(record));
  const spentBy = (account: string) => spentIn(readInstances(store), accountOf, account, Date.now());

  const ceilingsOverEveryAccount = ({ batch, worker, spec }: RentedGroup): Ceiling[] => [
    { name: "rentals.ceiling", ceiling: rentals.ceiling ?? 0, spent: () => spent(store, Date.now()) },
    ...(spec.max_cost === undefined
      ? []
      : [
          {
            name: batchLimitName(batch.name),
            ceiling: spec.max_cost,
            spent: () => spentByGroup(store, batch.name, worker, Date.now()),
          },
        ]),
  ];

  const ceilingsOf = (group: RentedGroup, account: RentalAccount): Ceiling[] => [
    ...ceilingsOverEveryAccount(group),
    ...(account.ceiling === undefined
      ? []
      : [{ name: `the ceiling of account ${account.id}`, ceiling: account.ceiling, spent: () => spentBy(account.id) }]),
  ];

  const overAny = (ceilings: Ceiling[], projected: number): string | undefined =>
    ceilings
      .map(({ name, ceiling, spent }) => overCeiling({ name, ceiling, spent: spent(), projected }))
      .find((over) => over !== undefined);

  const nearestCeiling = (group: RentedGroup, account: RentalAccount, pricePerHour: number) =>
    ceilingsOf(group, account)
      .map(({ name, ceiling, spent }) => ({
        name,
        ceiling,
        leftMs: pricePerHour === 0 ? Infinity : Math.max(0, ((ceiling - spent()) / pricePerHour) * MS_PER_HOUR),
      }))
      .reduce((soonest, each) => (each.leftMs < soonest.leftMs ? each : soonest));

  const oldestAt = (record: RentalInstance) => Date.parse(record.created_at) + maxInstanceSeconds(rentals) * 1000;

  const rentalEvent = (subject: string, batch: string, state: string, data: object): RunnerEvent => ({
    type: `thurcast.rental.${state}`,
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
        ...(record.account === undefined ? {} : { account: record.account }),
        gpu_type: record.gpu_type,
        gpu_count: record.gpu_count,
        price_per_hour: record.price_per_hour,
        cost: costOf(record, Date.now()),
        jobs: record.jobs,
        ...(record.ended === undefined ? {} : { ended: record.ended }),
      }),
    );
  };

  const secretValues = new Set<string>();
  const masked = (text: string) => [...secretValues].reduce((said, value) => said.replaceAll(value, MASK), text);

  const trouble = (message: string) => {
    troubled = true;
    warn(masked(message));
  };

  async function forgetSecrets(record: RentalInstance) {
    if (!record.secrets) return;
    const kept: string[] = [];
    for (const name of record.secrets)
      try {
        await providerOfRecord(record).secrets?.delete(name);
      } catch (error) {
        if (!(error instanceof ProviderError) && !(error instanceof RentalRefusal)) throw error;
        kept.push(name);
        trouble(`the secret ${name} could not be deleted from the provider: ${error.message}`);
      }
    record.secrets = kept;
    if (kept.length === 0) delete record.secrets;
    writeInstance(store, record);
  }

  async function secretEnv(provider: Provider, group: RentedGroup, record: RentalInstance) {
    const references: Record<string, string> = {};
    for (const [variable, name] of Object.entries(group.spec.secrets ?? {})) {
      const value = lookupSecret(env, name);
      if (value === undefined) throw new RentalRefusal(missingSecret(name));
      if (!provider.secrets) throw new RentalRefusal(`${provider.name} keeps no secrets, and the worker needs one`);
      secretValues.add(value);
      const kept = `${record.name}-${variable}-${Date.now().toString(36)}`.replace(NOT_A_SECRET_CHARACTER, "-");
      record.secrets = [...(record.secrets ?? []), kept];
      writeInstance(store, record);
      await provider.secrets.create(kept, value);
      references[variable] = provider.secrets.reference(kept);
    }
    return references;
  }

  function account(record: RentalInstance) {
    const batch = writeBatchRecord(store, record.batch, Date.now());
    openFindingWhenUnder(store, batch, rentals.minComputeShare, { round: record.round, stages: record.stages });
  }

  function closeNow(record: RentalInstance, ended: InstanceEnd) {
    const closed = { ...record, deleted_at: new Date().toISOString(), ended };
    save(closed);
    settle(store, closed.name, costOf(closed, Date.now()), trouble);
    account(record);
  }

  function close(record: RentalInstance, ended: InstanceEnd, deletedAt = new Date().toISOString()) {
    const onDisk = readInstance(store, record.name);
    record.deleted_at = onDisk?.deleted_at ?? deletedAt;
    record.ended = onDisk?.deleted_at ? (onDisk.ended ?? ended) : ended;
    save(record);
    settle(store, record.name, costOf(record, Date.now()), trouble);
    account(record);
  }

  async function deleteByName(provider: Provider, name: string): Promise<number> {
    const named = (await provider.listInstances()).filter(
      (instance) => instance.name === name && instance.status !== "deleted",
    );
    for (const instance of named) await provider.deleteInstance(instance.id);
    return named.length;
  }

  async function removeAndConfirm(record: RentalInstance, id: string): Promise<boolean> {
    const provider = providerOfRecord(record);
    let problem = "it is still listed";
    for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt += 1) {
      try {
        await provider.deleteInstance(id);
        const left = await provider.getInstance(id);
        if (left === undefined || left.status === "deleted") {
          close(record, "refused");
          await forgetSecrets(record);
          return true;
        }
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        problem = error.message;
      }
      if (attempt < DELETE_ATTEMPTS) await sleep(DELETE_RETRY_PAUSE_MS * attempt);
    }
    trouble(
      `the rented instance ${record.name} (${id}) is not confirmed deleted: ${problem}. It may still be billed: run thurcast rentals watchdog`,
    );
    await forgetSecrets(record);
    return false;
  }

  async function remove(record: RentalInstance, ended: InstanceEnd): Promise<boolean> {
    try {
      if (record.id === null) await deleteByName(providerOfRecord(record), record.name);
      else await providerOfRecord(record).deleteInstance(record.id);
    } catch (error) {
      if (!(error instanceof ProviderError) && !(error instanceof RentalRefusal)) throw error;
      trouble(
        `the rented instance ${record.name} (${record.id ?? "no id yet"}) could not be deleted: ${error.message}. It may still be billed: run thurcast rentals watchdog`,
      );
      await forgetSecrets(record);
      return false;
    }
    close(record, ended);
    await forgetSecrets(record);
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

  const firstWait = (group: RentedGroup, since: number): RentalWait => ({
    version: 2,
    batch: group.batch.name,
    worker: group.worker,
    gpu_type: group.spec.gpu_type,
    ...fallbacksOf(group.spec),
    since: new Date(since).toISOString(),
    attempts: 1,
    last_at: new Date().toISOString(),
  });

  function refused(group: RentedGroup, said: string, record?: RentalInstance): { held: string } {
    const reason = masked(said);
    endedIn.set(idOf(group), reason);
    writeWait(store, {
      ...(waits.get(idOf(group)) ?? firstWait(group, Date.now())),
      ended: reason,
      ...(record ? { instance: record.name } : {}),
    });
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
      ended === "drained" ? "drained" : INTERRUPTING.has(ended) ? "interrupted" : "refused",
      session.record,
      reason,
    );
  }

  function release(session: Session, ended: InstanceEnd, reason?: string): Promise<void> {
    if (sessions.get(idOf(session.group)) !== session) return Promise.resolve();
    sessions.delete(idOf(session.group));
    releasedRecords.set(idOf(session.group), session.record);
    clearTimeout(session.limitTimer);
    const released = deleteAndNote(session, ended, reason);
    releasing.add(released);
    return released.finally(() => releasing.delete(released));
  }

  const tooOld = (id: string) =>
    `the instance ${id} reached its maximum age of ${maxInstanceSeconds(rentals)} s: it was deleted, with any job it was running`;

  function deleteAtItsLimit(session: Session) {
    const { name, ceiling, leftMs } = nearestCeiling(session.group, session.account, session.record.price_per_hour);
    const ageLeftMs = Math.max(0, oldestAt(session.record) - Date.now());
    const [ended, reason]: [InstanceEnd, string] =
      ageLeftMs < leftMs
        ? ["max-age", tooOld(session.id)]
        : [
            "budget",
            `${name} ${usd(ceiling)} was reached: the instance ${session.id} was deleted, with any job it was running`,
          ];
    const limitInMs = Math.min(ageLeftMs, leftMs);
    if (limitInMs > MAX_TIMER_MS) return;
    session.limitTimer = setTimeout(() => {
      session.limitReason = reason;
      endedIn.set(idOf(session.group), reason);
      session.given.abort();
      void release(session, ended, reason).catch((error: unknown) =>
        trouble(`the instance ${session.id} was not deleted at its limit: ${(error as Error).message}`),
      );
    }, limitInMs);
  }

  async function untilTheWorkerAnswers(
    group: RentedGroup,
    account: RentalAccount,
    record: RentalInstance,
    instance: Instance,
    port: number,
    probePath: string,
  ): Promise<{ url: string } | { problem: string; ended: InstanceEnd }> {
    const allowedMs = startTimeoutMs(rentals, group.spec.startup_seconds);
    const deadline = Date.now() + allowedMs;
    const atTheCeiling = ({ name, ceiling }: Pick<Ceiling, "name" | "ceiling">) => ({
      problem: `${name} ${usd(ceiling)} was reached while the instance ${instance.id} was starting: it was deleted`,
      ended: "budget" as const,
    });
    const atItsOldest = { problem: tooOld(instance.id), ended: "max-age" as const };
    const limitReached = () => {
      const reached = ceilingsOf(group, account).find(({ ceiling, spent }) => spent() >= ceiling);
      if (reached) return atTheCeiling(reached);
      return Date.now() >= oldestAt(record) ? atItsOldest : undefined;
    };
    const limitTheProviderStoppedAt = () => {
      const stopAt = Date.parse(record.stop_at ?? "");
      if (!(Date.now() + PROVIDER_CLOCK_AHEAD_MS >= stopAt)) return undefined;
      return stopAt >= oldestAt(record)
        ? atItsOldest
        : atTheCeiling(nearestCeiling(group, account, record.price_per_hour));
    };
    for (;;) {
      if (stopping) return { problem: "the runner was stopped", ended: "stopped" };
      if (takesTheStop()) return { problem: STOPPED_WAITING, ended: "stopped" };
      const limit = limitReached();
      if (limit) return limit;
      const now = await providerOfRecord(record)
        .getInstance(instance.id)
        .catch((error: unknown) => (error instanceof ProviderError ? instance : Promise.reject(error)));
      if (!now || ["stopped", "failed", "deleted"].includes(now.status))
        return (
          limitReached() ??
          limitTheProviderStoppedAt() ?? {
            problem: `the instance ${instance.id} ended as ${now?.status ?? "deleted"} before its worker answered`,
            ended: "interrupted",
          }
        );
      const url = now.endpoints[port];
      if (now.status === "running" && url !== undefined && (await answers(`${url}${probePath}`))) return { url };
      if (Date.now() >= deadline)
        return {
          problem: `the instance ${instance.id} did not start within ${allowedMs / 1000} s`,
          ended: "start-timeout",
        };
      await sleep(pollMs(rentals));
    }
  }

  const candidatesFor = (group: RentedGroup): RentalAccount[] =>
    group.account === undefined
      ? orderedAccounts(rentals).filter((account) => account.enabled)
      : orderedAccounts(rentals).filter((account) => account.id === group.account);

  async function rent(group: RentedGroup, jobs: number, probePath: string): Promise<Placed> {
    const since = Date.now();
    currentWait = undefined;
    const asked: Asked = { reusable: new Map(), refusing: new Set(), waits: false };
    for (let attempts = 1; ; attempts += 1) {
      const unreadable = readTheSettingsAgain();
      if (unreadable) return refused(group, `no instance was created: ${unreadable}`);
      const tried = await rentNow(group, jobs, probePath, asked);
      if (!("tryAgain" in tried)) {
        if ("held" in tried) takesTheStop();
        return tried;
      }
      if (!mayWait) return refused(group, tried.tryAgain, tried.record);
      if (takesTheStop()) return refused(group, notRented(group, STOPPED_WAITING), tried.record);
      const kept = await deleteEveryMachine();
      if (kept) return refused(group, `${tried.tryAgain}; the run does not wait while ${kept} may still be billed`);
      const until = since + gpuWaitSeconds(rentals) * 1000;
      const wait = { ...firstWait(group, since), until: new Date(until).toISOString(), attempts };
      waits.set(idOf(group), wait);
      currentWait = wait;
      writeWait(store, wait);
      if (attempts === 1)
        publish(
          rentalEvent(idOf(group), group.batch.name, "waiting", {
            worker: group.worker,
            stages: group.stages,
            gpu_type: wait.gpu_type,
            until: wait.until,
          }),
        );
      const ended = await pauseBeforeTheNextAttempt(until);
      if (ended) {
        mayWait = false;
        return refused(group, notRented(group, ended), tried.record);
      }
    }
  }

  async function deleteEveryMachine(): Promise<string | undefined> {
    await Promise.allSettled([...releasing]);
    for (const session of [...sessions.values()]) await release(session, "drained");
    const undeleted = () => readInstances(store).filter((record) => record.deleted_at === null);
    for (let attempt = 1; undeleted().length > 0 && attempt < DELETE_ATTEMPTS; attempt += 1) {
      await sleep(DELETE_RETRY_PAUSE_MS * attempt);
      for (const record of undeleted()) await remove(record, "drained");
    }
    const names = undeleted().map(({ name }) => name);
    return names.length === 0 ? undefined : names.join(", ");
  }

  function readTheSettingsAgain(): string | undefined {
    try {
      rentals = readSettings(store).rentals ?? {};
      providers.clear();
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  }

  const notRented = ({ spec }: RentedGroup, why: string) =>
    `no ${spec.gpu_type}${spec.fallback_gpus ? ` or other listed type` : ""} was rented: ${why}`;

  function takesTheStop(): boolean {
    if (!currentWait || !isAskedToStop(store, currentWait)) return false;
    stopIsHonoured(store);
    mayWait = false;
    return true;
  }

  async function pauseBeforeTheNextAttempt(until: number): Promise<string | undefined> {
    const next = Math.min(until, Date.now() + gpuRetryMs(rentals));
    for (;;) {
      if (stopping) return "the runner was stopped while it waited";
      if (takesTheStop()) return STOPPED_WAITING;
      const left = next - Date.now();
      if (left <= 0) break;
      await sleep(Math.min(left, WAIT_CHECK_MS));
    }
    return Date.now() >= until ? "none was free in the longest time a run waits" : undefined;
  }

  type Asked = { reusable: Map<string, RentalInstance>; refusing: Set<string>; waits: boolean };
  type AskedInVain = { tryAgain: string; record: RentalInstance | undefined };

  async function rentNow(
    group: RentedGroup,
    jobs: number,
    probePath: string,
    asked: Asked,
  ): Promise<Placed | AskedInVain> {
    const missing = missingSetting(rentals);
    if (missing) return refused(group, `no instance was created: ${missing}`);
    const absent = Object.values(group.spec.secrets ?? {}).find((name) => lookupSecret(env, name) === undefined);
    if (absent) return refused(group, `no instance was created: ${missingSecret(absent)}`);
    const candidates = candidatesFor(group);
    if (candidates.length === 0)
      return refused(
        group,
        `no instance was created: ${group.account === undefined ? "no account in rentals.accounts is enabled" : `no account ${group.account} is in rentals.accounts`}`,
      );
    const passedOver: string[] = [];
    const because = (account: RentalAccount, why: string) =>
      candidates.length === 1 ? why : `account ${account.id}: ${why}`;
    let last: RentalInstance | undefined;
    let mayBeFreeLater = false;
    const choices = gpuChoicesOf(group.spec);
    const offers = choices.flatMap(({ gpu_type }) => candidates.map((account) => ({ gpu_type, account })));
    const ofType = (account: RentalAccount, gpuType: string) => `${account.id}/${gpuType}`;
    const isAsked = ({ gpu_type, account }: (typeof offers)[number]) =>
      !asked.refusing.has(account.id) && !asked.refusing.has(ofType(account, gpu_type));
    for (const offer of offers) {
      const { gpu_type, account } = offer;
      if (!isAsked(offer)) continue;
      if (passedOver.length > 0 && mayWait && takesTheStop())
        return refused(group, notRented(group, STOPPED_WAITING), last);
      const tried = await rentIn(account, group, gpu_type, jobs, probePath, asked.reusable.get(account.id));
      if ("url" in tried) return tried;
      if ("stop" in tried) return refused(group, `no instance was created: ${tried.stop}; ${jobs} jobs remain`, last);
      last = tried.record;
      if ("held" in tried) return refused(group, tried.held, tried.record);
      passedOver.push(because(account, choices.length === 1 ? tried.passed : `${gpu_type}: ${tried.passed}`));
      const costNothing = tried.record !== undefined && tried.record.deleted_at === tried.record.created_at;
      if (tried.record && costNothing) asked.reusable.set(account.id, tried.record);
      else if (tried.record) asked.reusable.delete(account.id);
      if (tried.why === "account refused") asked.refusing.add(account.id);
      if (tried.why === "type refused") asked.refusing.add(ofType(account, gpu_type));
      mayBeFreeLater ||= tried.why === "ask again" || (tried.why === "no answer" && asked.waits);
    }
    const why = `no instance was created: ${passedOver.join("; ")}`;
    asked.waits = mayBeFreeLater && offers.some(isAsked);
    return asked.waits ? { tryAgain: why, record: last } : refused(group, why, last);
  }

  function limitPassed(
    account: RentalAccount,
    group: RentedGroup,
    jobs: number,
    record: string,
    pricePerHour: number,
  ): { why: string; holdsEverywhere: boolean } | undefined {
    const { spec } = group;
    const count = spec.gpu_count ?? 1;
    if (spec.max_price_per_hour !== undefined && pricePerHour > spec.max_price_per_hour * count)
      return {
        why: `it costs ${usd(pricePerHour)} per hour, over the ${usd(spec.max_price_per_hour * count)} the batch allows`,
        holdsEverywhere: false,
      };
    const projected = costOfSeconds(pricePerHour, projectedSeconds(spec, jobs));
    const overEverywhere = overAny(ceilingsOverEveryAccount(group), projected);
    if (overEverywhere) return { why: overEverywhere, holdsEverywhere: true };
    const overAccount = overAny(ceilingsOf(group, account), projected);
    if (overAccount) return { why: `${overAccount}; ${jobs} jobs remain`, holdsEverywhere: false };
    const answer = askToRent(store, {
      record,
      batch: group.batch.name,
      projected: startedBy.kind === "person" ? projected : atLeastAsBefore(store, { ...group, jobs }, projected),
      startedBy,
      agentCap: agentCapOf(store),
    });
    return answer.allowed ? undefined : { why: answer.why, holdsEverywhere: true };
  }

  type Tried =
    | { url: string; pollMs: number | undefined }
    | { passed: string; why: "not asked" | "no answer" | "ask again"; record?: undefined }
    | { passed: string; why: "ask again" | "type refused" | "account refused"; record: RentalInstance }
    | { stop: string; record?: undefined }
    | { held: string; record: RentalInstance };

  async function rentIn(
    account: RentalAccount,
    group: RentedGroup,
    gpuType: string,
    jobs: number,
    probePath: string,
    earlier: RentalInstance | undefined,
  ): Promise<Tried> {
    const { spec } = group;
    const count = spec.gpu_count ?? 1;
    const priceIn = async (asked: Provider) => (await asked.priceOf(gpuType, spec.cloud ?? DEFAULT_CLOUD)) * count;
    let provider: Provider;
    let pricePerHour: number;
    try {
      provider = account.enabled ? providerIn(account.id) : providerOf(account, rentals, env);
      pricePerHour = await priceIn(provider);
    } catch (error) {
      if (error instanceof RentalRefusal) return { passed: error.message, why: "not asked" };
      if (error instanceof ProviderError && error.status === TOO_MANY_REQUESTS)
        return { passed: error.message, why: "ask again" };
      if (error instanceof ProviderError)
        return { passed: error.message, why: isAnswer(error) ? "not asked" : "no answer" };
      throw error;
    }
    const name =
      earlier?.name ??
      `${instancePrefix(ensureStoreId(store))}${group.batch.name}-${group.worker.replace(NOT_A_NAME_CHARACTER, "-")}-${Date.now().toString(36)}`;
    const over = limitPassed(account, group, jobs, name, pricePerHour);
    if (over)
      return over.holdsEverywhere && !spec.fallback_gpus ? { stop: over.why } : { passed: over.why, why: "not asked" };
    const seconds = projectedSeconds(spec, jobs);

    const record: RentalInstance = {
      version: 2,
      name,
      provider: provider.name,
      ...(rentals.accounts === undefined ? {} : { account: account.id }),
      id: null,
      batch: group.batch.name,
      round: group.batch.round,
      worker: group.worker,
      stages: group.stages,
      gpu_type: gpuType,
      gpu_count: count,
      price_per_hour: pricePerHour,
      projected_seconds: seconds,
      started_by: startedBy,
      created_at: new Date().toISOString(),
      running_at: null,
      deleted_at: null,
      jobs: 0,
      sampled: { model_load: 0, compute: 0, waiting: 0 },
      transfers: { files: 0, bytes: 0, retries: 0 },
      ...(earlier?.secrets ? { secrets: earlier.secrets } : {}),
    };
    if (earlier) writeInstance(store, record);
    else save(record);
    if (stopping) {
      close(record, "stopped", record.created_at);
      return { held: "the runner was stopped", record };
    }
    const stopTime = () =>
      new Date(
        Math.min(oldestAt(record), Date.now() + nearestCeiling(group, account, record.price_per_hour).leftMs),
      ).toISOString();
    let stopAt = stopTime();
    let instance: Instance;
    creators.set(record.name, provider);
    try {
      const secrets = await secretEnv(provider, group, record);
      if (record.secrets) {
        const risen = await priceIn(provider).catch((error: unknown) =>
          error instanceof ProviderError ? pricePerHour : Promise.reject(error),
        );
        if (hasRisen(pricePerHour, risen)) {
          const passed = limitPassed(account, group, jobs, name, risen);
          if (passed) throw new OverALimit(passed.why);
          record.price_per_hour = risen;
          writeInstance(store, record);
          stopAt = stopTime();
        }
      }
      instance = await provider.createInstance({
        name: record.name,
        image: spec.image,
        gpuType,
        gpuCount: count,
        port: spec.port,
        stopAt,
        ...(spec.command === undefined ? {} : { command: spec.command }),
        ...(spec.min_ram_gb === undefined ? {} : { minRamGb: spec.min_ram_gb }),
        ...(spec.disk_gb === undefined ? {} : { diskGb: spec.disk_gb }),
        ...(spec.cloud === undefined ? {} : { cloud: spec.cloud }),
        ...(spec.volume === undefined ? {} : { volume: spec.volume }),
        ...(spec.min_cuda === undefined ? {} : { minCuda: spec.min_cuda }),
        ...(spec.env === undefined && spec.secrets === undefined ? {} : { env: { ...spec.env, ...secrets } }),
      });
    } catch (error) {
      if (error instanceof OverALimit) {
        await forgetSecrets(record);
        close(record, "refused", record.created_at);
        return { held: `no instance was created: ${error.message}`, record };
      }
      if (!(error instanceof ProviderError) && !(error instanceof RentalRefusal)) throw error;
      const isTooSoon = error instanceof ProviderError && error.status === TOO_MANY_REQUESTS;
      const left =
        (error instanceof OutOfStock && isAnswer(error)) || isTooSoon
          ? 0
          : await deleteByName(provider, record.name).catch((failure: unknown) =>
              failure instanceof ProviderError ? undefined : Promise.reject(failure),
            );
      const { secrets } = record;
      await forgetSecrets(record);
      const answered = !(error instanceof ProviderError) || isAnswer(error) || isTooSoon;
      if (secrets && !answered) record.secrets = secrets;
      if (left === undefined) {
        writeInstance(store, record);
        trouble(
          `the creation of ${record.name} failed and the provider could not be asked whether it exists: run thurcast rentals watchdog`,
        );
        return { held: `no instance was created: ${error.message}`, record };
      }
      if (!answered && !(error instanceof OutOfStock)) {
        if (left === 0) {
          writeInstance(store, Object.assign(record, { stop_at: stopAt }));
          trouble(
            `the creation of ${record.name} had no answer and no machine of that name is listed yet: the next run looks again, and so does thurcast rentals watchdog`,
          );
        } else close(record, "refused");
        return { held: `no instance was created: ${error.message}`, record };
      }
      if ((error instanceof OutOfStock && left === 0) || isTooSoon) {
        if (earlier) {
          writeInstance(store, Object.assign(record, { deleted_at: record.created_at, ended: "refused" }));
          giveBack(store, record.name, trouble);
        } else close(record, "refused", record.created_at);
        return { passed: error.message, why: "ask again", record };
      }
      close(record, "refused", left === 0 ? record.created_at : undefined);
      return { passed: error.message, why: refusesTheAccount(error) ? "account refused" : "type refused", record };
    }
    try {
      record.id = instance.id;
      clearWait(store, { batch: group.batch.name, worker: group.worker });
      waits.delete(idOf(group));
      const checkedPrice = record.price_per_hour;
      if (instance.pricePerHour > 0) record.price_per_hour = instance.pricePerHour;
      const stopTaken = isNoLaterThan(instance.stopAt, stopAt);
      if (stopTaken) record.stop_at = stopAt;
      save(record);
      const passed = hasRisen(checkedPrice, record.price_per_hour)
        ? limitPassed(account, group, jobs, name, record.price_per_hour)
        : undefined;
      if (passed) {
        const isGone = await removeAndConfirm(record, instance.id);
        return {
          held: `the instance ${instance.id} ${isGone ? "was deleted" : "is not confirmed deleted and may still be billed"}: it costs ${usd(record.price_per_hour)} per hour, not the ${usd(checkedPrice)} read before it was asked for: ${passed.why}`,
          record,
        };
      }
      if (!stopTaken) {
        await remove(record, "refused");
        return {
          held: `the instance ${instance.id} was deleted: ${provider.name} did not take the stop time ${stopAt}, so nothing would stop it if this machine died`,
          record,
        };
      }
      if (stopping) {
        await remove(record, "stopped");
        return { held: "the runner was stopped", record };
      }

      const started = await untilTheWorkerAnswers(group, account, record, instance, spec.port, probePath);
      if ("problem" in started) {
        await remove(record, started.ended);
        return { held: started.problem, record };
      }
      await forgetSecrets(record);
      record.running_at = new Date().toISOString();
      save(record);
      const session: Session = {
        group,
        account,
        record,
        id: instance.id,
        url: started.url,
        given: new AbortController(),
      };
      sessions.set(idOf(group), session);
      releasedRecords.delete(idOf(group));
      deleteAtItsLimit(session);
      return { url: started.url, pollMs: spec.poll_ms };
    } catch (error) {
      const notDone = (what: string) => (failure: unknown) => {
        trouble(
          `the rented instance ${record.name} (${instance.id}) could not be ${what}: ${(failure as Error).message}`,
        );
        return false;
      };
      const deleted = await provider.deleteInstance(instance.id).then(() => true, notDone("deleted"));
      await forgetSecrets(record).catch(notDone("rid of its secrets"));
      if (deleted)
        try {
          close(record, "interrupted");
        } catch (failure) {
          notDone("recorded as deleted")(failure);
        }
      throw error;
    }
  }

  async function sweepIn(
    account: string,
    records: RentalInstance[],
    alone: boolean,
    mustAsk: () => boolean,
    batchStates: () => ReadonlyMap<string, BatchState>,
  ): Promise<Swept[]> {
    const everyOpen = records.filter((record) => record.deleted_at === null);
    const open = everyOpen.filter((record) => accountOf(record) === account);
    let provider: Provider;
    let all: Instance[];
    try {
      provider = providerIn(account);
      all = (await provider.listInstances()).filter((instance) => instance.status !== "deleted");
    } catch (error) {
      if (!(error instanceof RentalRefusal) && !(error instanceof ProviderError)) throw error;
      if (open.length > 0)
        trouble(
          `${open.length} rented instances of account ${account} have no deletion on record and the provider was not asked about them: ${error.message}`,
        );
      else if (missingSetting(rentals) === undefined && mustAsk())
        trouble(`the provider of account ${account} was not asked which instances exist: ${error.message}`);
      const left = records.filter((record) => accountOf(record) === account).flatMap(({ secrets = [] }) => secrets);
      if (left.length > 0)
        warn(masked(`account ${account} still keeps the secrets ${left.join(", ")}: ${error.message}`));
      return [];
    }
    const states = batchStates();
    const storeId = storeIdOf(store);
    const ours = (name: string) =>
      (storeId !== undefined && name.startsWith(instancePrefix(storeId))) ||
      everyOpen.some((record) => record.name === name);
    const swept: Swept[] = [];
    const maxSeconds = maxInstanceSeconds(rentals);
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
              : age > maxSeconds
                ? `it is older than rentals.maxInstanceSeconds (${maxSeconds} s)`
                : undefined;
      if (reason === undefined) continue;
      try {
        await provider.deleteInstance(instance.id);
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
    for (const record of readInstances(store))
      if (record.secrets && record.deleted_at !== null && accountOf(record) === account) await forgetSecrets(record);
    return swept;
  }

  return {
    get troubled() {
      return troubled;
    },

    masked,

    isLive: (group: RentedGroup) => sessions.has(idOf(group)),

    machineOf: (group: RentedGroup): RentalInstance | undefined => sessions.get(idOf(group))?.record,

    hasOpenRecords: (): boolean => readInstances(store).some((record) => record.deleted_at === null || record.secrets),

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
        const why = session.limitReason ?? endedIn.get(idOf(group));
        throw why === undefined ? error : new JobFailure(why);
      }
    },

    async place(group: RentedGroup, plans: StagePlan[], held: ReadonlySet<string>, jobKey: string): Promise<Placed> {
      if (stopping) return { held: "the runner was stopped" };
      const ended = endedIn.get(idOf(group));
      if (ended !== undefined) return { held: ended };
      const session = sessions.get(idOf(group));
      const ofGroup = plansOfGroup(group, plans);
      if (session) {
        const over = overAny(
          ceilingsOf(group, session.account),
          costOfSeconds(session.record.price_per_hour, group.spec.seconds_per_job),
        );
        const hasWorked = session.record.jobs > 0;
        const isTooOld = hasWorked && Date.now() + group.spec.seconds_per_job * 1000 > oldestAt(session.record);
        if (!over && !isTooOld) return { url: session.url, pollMs: group.spec.poll_ms };
        const why = over ?? `it reaches its maximum age of ${maxInstanceSeconds(rentals)} s before that job can end`;
        const reason = `the instance ${session.id} was deleted before the next job: ${why}`;
        await release(session, over ? "budget" : "max-age", reason);
        endedIn.set(idOf(group), reason);
        return { held: reason };
      }
      const jobs = ofGroup.filter(
        (plan) => willBeQueued(plan) || (plan.kind === "runnable" && !held.has(plan.key)),
      ).length;
      renting = rent(group, jobs, `/jobs/${jobKey}`);
      return renting;
    },

    observe(group: RentedGroup, samples: GpuSample[]) {
      const session = sessions.get(idOf(group));
      if (!session) return;
      const sampled = sampledSeconds(samples);
      session.record.jobs += 1;
      for (const part of ["model_load", "compute", "waiting"] as const) session.record.sampled[part] += sampled[part];
      save(session.record);
    },

    countTransfers(group: RentedGroup, transferred: Transferred) {
      const session = sessions.get(idOf(group));
      const record = session?.record ?? releasedRecords.get(idOf(group));
      if (!record) return;
      addTransfers(record, transferred);
      writeInstance(store, record);
      if (record.deleted_at !== null) writeBatchRecord(store, record.batch, Date.now());
    },

    async giveUp(group: RentedGroup, reason: string): Promise<void> {
      const session = sessions.get(idOf(group));
      if (!session) return;
      endedIn.set(idOf(group), reason);
      session.given.abort();
      await release(session, "interrupted", reason);
    },

    async lost(group: RentedGroup, whyUnusable?: string): Promise<string | undefined> {
      const session = sessions.get(idOf(group));
      if (!session) return undefined;
      const instance = await providerOfRecord(session.record)
        .getInstance(session.id)
        .catch((error: unknown) => (error instanceof ProviderError ? ("unreachable" as const) : Promise.reject(error)));
      if (session.limitReason !== undefined) return session.limitReason;
      const status = instance === "unreachable" ? "the provider cannot be reached" : (instance?.status ?? "deleted");
      if (status === "running" && whyUnusable === undefined && (await answers(session.url))) return undefined;
      const reason = `the rented instance ${session.id} was interrupted (${status === "running" ? `its worker ${whyUnusable ?? "stopped answering"}` : status}); the next run rents again and makes only what was not home yet`;
      endedIn.set(idOf(group), reason);
      session.given.abort();
      await release(session, "interrupted", reason);
      return reason;
    },

    whyEnded: (group: RentedGroup): string | undefined => endedIn.get(idOf(group)),

    hasRoomFor(group: RentedGroup, jobs: number): boolean {
      const session = sessions.get(idOf(group));
      if (!session || stopping) return false;
      const seconds = jobs * group.spec.seconds_per_job;
      return (
        Date.now() + seconds * 1000 <= oldestAt(session.record) &&
        !overAny(ceilingsOf(group, session.account), costOfSeconds(session.record.price_per_hour, seconds))
      );
    },

    async settle(plans: StagePlan[], held: ReadonlySet<string>, working?: RentedGroup) {
      for (const session of [...sessions.values()]) {
        if (working && idOf(working) === idOf(session.group)) continue;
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
      for (const session of sessions.values()) {
        endedIn.set(idOf(session.group), ended === "stopped" ? "the runner was stopped" : "the run ended");
        session.given.abort();
      }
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
      const records = readInstances(store);
      const open = records.filter((record) => record.deleted_at === null || record.secrets);
      const [first] = orderedAccounts(rentals);
      const asked = new Set([...orderedAccounts(rentals).map((account) => account.id), ...open.map(accountOf)]);
      if (asked.size === 0 && mustAsk && missingSetting(rentals) === undefined)
        trouble("no account is in rentals.accounts, so no provider was asked which instances exist");
      const swept: Swept[] = [];
      for (const account of asked)
        swept.push(
          ...(await sweepIn(
            account,
            records,
            alone,
            () => mustAsk && (account === first?.id || isKeyed(account)),
            batchStates,
          )),
        );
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
  accounts: AccountStatus[];
};

export type AccountStatus = {
  id: string;
  provider: string;
  label: string;
  enabled: boolean;
  ceiling: number | null;
  spent: number;
};

export function rentalStatus(store: string): RentalStatus {
  const rentals = readSettings(store).rentals;
  const now = Date.now();
  const records = readInstances(store);
  const total = records.reduce((sum, record) => sum + costOf(record, now), 0);
  return {
    enabled: rentals?.enabled === true,
    ceiling: rentals?.ceiling ?? null,
    spent: total,
    remaining: rentals?.ceiling === undefined ? null : Math.max(0, rentals.ceiling - total),
    missing: missingSetting(rentals) ?? null,
    accounts: orderedAccounts(rentals).map((account) => ({
      id: account.id,
      provider: account.provider,
      label: account.label,
      enabled: account.enabled,
      ceiling: account.ceiling ?? null,
      spent: spentIn(records, (record) => accountOfRecord(record, rentals), account.id, now),
    })),
    open: records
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
