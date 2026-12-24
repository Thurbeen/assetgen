import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import Type, { type Static } from "typebox";
import { NAME } from "../compat.ts";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { lock } from "../runner/lock.ts";
import { Timestamp, Version } from "../schema/common.ts";
import { readJson } from "../store.ts";
import { usd } from "./budget.ts";
import { rentalsDir } from "./ledger.ts";

const closed = { additionalProperties: false } as const;
const Usd = Type.Number({ minimum: 0 });

export const GrantUse = Type.Object(
  {
    record: Type.String({ minLength: 1, description: "the name of the rented instance record this use pays for" }),
    batch: Type.String({ minLength: 1 }),
    started_by: Type.String({ description: "the session or Task that started the run" }),
    at: Timestamp,
    reserved: Type.Unsafe<number>({
      ...Usd,
      description: "the projected cost held back when the machine was asked for",
    }),
    cost: Type.Optional(Type.Unsafe<number>({ ...Usd, description: "the real cost, once the machine is deleted" })),
  },
  closed,
);

export const Grant = Type.Object(
  {
    version: Version(1),
    id: Type.String({ pattern: "^g-[0-9]{8}T[0-9]{6}Z$" }),
    amount: Type.Unsafe<number>({
      ...Usd,
      description: "USD that agents may spend on rented machines under this grant",
    }),
    granted_by: Type.String({ minLength: 1 }),
    granted_at: Timestamp,
    expires_at: Timestamp,
    revoked_at: Type.Optional(Timestamp),
    revoked_by: Type.Optional(Type.String()),
    uses: Type.Array(GrantUse),
  },
  {
    ...closed,
    title: "Rental grant",
    description: "a budget a person grants agents for rented machines, with an expiry",
  },
);

export type GrantUse = Static<typeof GrantUse>;
export type Grant = Static<typeof Grant>;

export type GrantStanding = "active" | "expired" | "revoked" | "used up";

export type GrantState = {
  id: string;
  standing: GrantStanding;
  amount: number;
  left: number;
  reserved: number;
  spent: number;
  granted_by: string;
  granted_at: string;
  expires_at: string;
  uses: GrantUse[];
};

export type Starter = { kind: "person"; who: string } | { kind: "agent"; name: string };

export type Asked = { record: string; batch: string; projected: number; startedBy: Starter; agentCap: number };

export type Allowed =
  { allowed: true; by: "a person" | "the agent cap" | "the grant" } | { allowed: false; why: string };

export const MAX_GRANT_HOURS = 24 * 7;
export const GRANT_COMMAND = `${NAME} rental grant USD --hours N`;

const grantsDir = (store: string) => join(rentalsDir(store), "grants");
const grantPath = (store: string, id: string) => join(grantsDir(store), `${id}.json`);
const lockName = (store: string) => `${NAME}-grants-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

const idAt = (now: number) => `g-${new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "")}`;

export function readGrants(store: string): Grant[] {
  if (!existsSync(grantsDir(store))) return [];
  return readdirSync(grantsDir(store))
    .filter((file) => file.endsWith(".json"))
    .map((file) => parse(Grant, readJson(join(grantsDir(store), file)), join(grantsDir(store), file)))
    .sort((a, b) => a.granted_at.localeCompare(b.granted_at));
}

const writeGrant = (store: string, grant: Grant) =>
  writeJsonAtomic(grantPath(store, grant.id), parse(Grant, grant, grantPath(store, grant.id)));

const held = (use: GrantUse) => use.cost ?? use.reserved;
const leftOf = (grant: Grant) => Math.max(0, grant.amount - grant.uses.reduce((sum, use) => sum + held(use), 0));

function standingOf(grant: Grant, now: number): GrantStanding {
  if (grant.revoked_at !== undefined) return "revoked";
  if (Date.parse(grant.expires_at) <= now) return "expired";
  return leftOf(grant) > 0 ? "active" : "used up";
}

export function grantState(store: string, now = Date.now()): GrantState | undefined {
  const grant = readGrants(store).at(-1);
  if (!grant) return undefined;
  const settled = grant.uses.filter((use) => use.cost !== undefined);
  return {
    id: grant.id,
    standing: standingOf(grant, now),
    amount: grant.amount,
    left: leftOf(grant),
    reserved: grant.uses.filter((use) => use.cost === undefined).reduce((sum, use) => sum + use.reserved, 0),
    spent: settled.reduce((sum, use) => sum + (use.cost ?? 0), 0),
    granted_by: grant.granted_by,
    granted_at: grant.granted_at,
    expires_at: grant.expires_at,
    uses: grant.uses,
  };
}

async function whileHeld<Result>(store: string, work: () => Result): Promise<Result> {
  const taken = await lock(lockName(store), "a rental grant change");
  try {
    return work();
  } finally {
    await taken.release();
  }
}

export class GrantRefusal extends Error {}

export type NewGrant = { amount: number; hours: number; by: string; ceilingLeft: number | null };

export const giveGrant = (store: string, asked: NewGrant, now = Date.now()): Promise<Grant> =>
  whileHeld(store, () => {
    const { amount, hours, by, ceilingLeft } = asked;
    if (!Number.isFinite(amount) || amount <= 0) throw new GrantRefusal("a grant needs an amount in USD above 0");
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_GRANT_HOURS)
      throw new GrantRefusal(`a grant needs an expiry: --hours between 0 and ${MAX_GRANT_HOURS}`);
    if (ceilingLeft === null)
      throw new GrantRefusal(
        "the store has no rental ceiling: set one first, a grant is never above what is left of it",
      );
    if (amount > ceilingLeft)
      throw new GrantRefusal(`${usd(amount)} is above the ${usd(Math.max(0, ceilingLeft))} left of the store ceiling`);
    const at = new Date(now).toISOString();
    for (const earlier of readGrants(store).filter((each) => standingOf(each, now) === "active"))
      writeGrant(store, { ...earlier, revoked_at: at, revoked_by: `${by}, by a new grant` });
    const grant: Grant = {
      version: 1,
      id: idAt(now),
      amount,
      granted_by: by,
      granted_at: at,
      expires_at: new Date(now + hours * 3_600_000).toISOString(),
      uses: [],
    };
    writeGrant(store, grant);
    return grant;
  });

export const revokeGrant = (store: string, by: string, now = Date.now()): Promise<Grant | undefined> =>
  whileHeld(store, () => {
    const grant = readGrants(store).at(-1);
    if (!grant || grant.revoked_at !== undefined) return undefined;
    const revoked = { ...grant, revoked_at: new Date(now).toISOString(), revoked_by: by };
    writeGrant(store, revoked);
    return revoked;
  });

const NO_GRANT = `a person can grant a budget with: ${GRANT_COMMAND}`;

function refusalOf(grant: Grant | undefined, projected: number, now: number): string | undefined {
  if (!grant) return `no budget is granted; ${NO_GRANT}`;
  const standing = standingOf(grant, now);
  if (standing === "revoked") return `the budget was revoked at ${grant.revoked_at}; ${NO_GRANT}`;
  if (standing === "expired") return `the budget expired at ${grant.expires_at}; ${NO_GRANT}`;
  if (projected > leftOf(grant))
    return `this machine projects ${usd(projected)} and ${usd(leftOf(grant))} is left of the ${usd(grant.amount)} granted until ${grant.expires_at}; ${NO_GRANT}`;
  return undefined;
}

export const askToRent = (store: string, asked: Asked, now = Date.now()): Promise<Allowed> =>
  whileHeld(store, (): Allowed => {
    const { record, batch, projected, startedBy, agentCap } = asked;
    if (startedBy.kind === "person") return { allowed: true, by: "a person" };
    if (projected <= agentCap) return { allowed: true, by: "the agent cap" };
    const grant = readGrants(store).at(-1);
    const others = grant ? { ...grant, uses: grant.uses.filter((use) => use.record !== record) } : undefined;
    const why = refusalOf(others, projected, now);
    if (why || !others)
      return {
        allowed: false,
        why: `${startedBy.name} may not rent this: its projected cost of ${usd(projected)} is over the agent cap of ${usd(agentCap)} per run, and ${why}`,
      };
    const use = { record, batch, started_by: startedBy.name, at: new Date(now).toISOString(), reserved: projected };
    writeGrant(store, { ...others, uses: [...others.uses, use] });
    return { allowed: true, by: "the grant" };
  });

const changeUse = (store: string, record: string, change: (use: GrantUse) => GrantUse | undefined) =>
  whileHeld(store, () => {
    for (const grant of readGrants(store)) {
      if (!grant.uses.some((use) => use.record === record)) continue;
      const uses = grant.uses.flatMap((use) => (use.record === record ? (change(use) ?? []) : use));
      writeGrant(store, { ...grant, uses });
    }
  });

export const giveBack = (store: string, record: string): Promise<void> =>
  changeUse(store, record, (use) => (use.cost === undefined ? undefined : use));

export const settle = (store: string, record: string, cost: number): Promise<void> =>
  changeUse(store, record, (use) => ({ ...use, cost }));
