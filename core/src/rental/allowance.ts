import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import Type, { type Static } from "typebox";
import { NAME } from "../compat.ts";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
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

export const UNKNOWN_STARTER: Starter = { kind: "agent", name: "an unknown starter" };

export type Asked = { record: string; batch: string; projected: number; startedBy: Starter; agentCap: number };

export type Allowed =
  { allowed: true; by: "a person" | "the agent cap" | "the grant" } | { allowed: false; why: string };

export const MAX_GRANT_HOURS = 24 * 7;

const grantsDir = (store: string) => join(rentalsDir(store), "grants");
const grantPath = (store: string, id: string) => join(grantsDir(store), `${id}.json`);
const usesDir = (store: string, id: string) => join(grantsDir(store), `${id}.uses`);
const usePath = (store: string, id: string, record: string) => join(usesDir(store, id), `${record}.json`);

const idAt = (now: number) => `g-${new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "")}`;

const jsonIn = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder)
        .filter((file) => file.endsWith(".json"))
        .map((file) => join(folder, file))
    : [];

export const readGrants = (store: string): Grant[] =>
  jsonIn(grantsDir(store))
    .map((path) => parse(Grant, readJson(path), path))
    .sort((a, b) => a.granted_at.localeCompare(b.granted_at));

function readUse(path: string): GrantUse | undefined {
  try {
    return parse(GrantUse, readJson(path), path);
  } catch (error) {
    if (!existsSync(path)) return undefined;
    throw error;
  }
}

const usesOf = (store: string, id: string): GrantUse[] =>
  jsonIn(usesDir(store, id))
    .flatMap((path) => readUse(path) ?? [])
    .sort((a, b) => a.at.localeCompare(b.at) || a.record.localeCompare(b.record));

const writeGrant = (store: string, grant: Grant) =>
  writeJsonAtomic(grantPath(store, grant.id), parse(Grant, grant, grantPath(store, grant.id)));

const writeUse = (store: string, id: string, use: GrantUse) =>
  writeJsonAtomic(usePath(store, id, use.record), parse(GrantUse, use, usePath(store, id, use.record)));

const held = (use: GrantUse) => use.cost ?? use.reserved;
const leftOf = (grant: Grant, uses: GrantUse[]) =>
  Math.max(0, grant.amount - uses.reduce((sum, use) => sum + held(use), 0));

function standingOf(grant: Grant, uses: GrantUse[], now: number): GrantStanding {
  if (grant.revoked_at !== undefined) return "revoked";
  if (Date.parse(grant.expires_at) <= now) return "expired";
  return leftOf(grant, uses) > 0 ? "active" : "used up";
}

export function grantState(store: string, now = Date.now()): GrantState | undefined {
  const grant = readGrants(store).at(-1);
  if (!grant) return undefined;
  const uses = usesOf(store, grant.id);
  return {
    id: grant.id,
    standing: standingOf(grant, uses, now),
    amount: grant.amount,
    left: leftOf(grant, uses),
    reserved: uses.filter((use) => use.cost === undefined).reduce((sum, use) => sum + use.reserved, 0),
    spent: uses.reduce((sum, use) => sum + (use.cost ?? 0), 0),
    granted_by: grant.granted_by,
    granted_at: grant.granted_at,
    expires_at: grant.expires_at,
    uses,
  };
}

export class GrantRefusal extends Error {}

export type NewGrant = { amount: number; hours: number; by: string; ceilingLeft: number | null };

export function giveGrant(store: string, asked: NewGrant, now = Date.now()): Grant {
  const { amount, hours, by, ceilingLeft } = asked;
  if (!Number.isFinite(amount) || amount <= 0) throw new GrantRefusal("a grant needs an amount in USD above 0");
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_GRANT_HOURS)
    throw new GrantRefusal(`a grant needs an expiry: --hours between 0 and ${MAX_GRANT_HOURS}`);
  if (ceilingLeft === null)
    throw new GrantRefusal("the store has no rental ceiling: set one first, a grant is never above what is left of it");
  if (amount > ceilingLeft)
    throw new GrantRefusal(`${usd(amount)} is above the ${usd(Math.max(0, ceilingLeft))} left of the store ceiling`);
  const at = new Date(now).toISOString();
  for (const earlier of readGrants(store).filter((each) => each.revoked_at === undefined))
    writeGrant(store, { ...earlier, revoked_at: at, revoked_by: `${by}, by a new grant` });
  const grant: Grant = {
    version: 1,
    id: idAt(now),
    amount,
    granted_by: by,
    granted_at: at,
    expires_at: new Date(now + hours * 3_600_000).toISOString(),
  };
  writeGrant(store, grant);
  return grant;
}

export function revokeGrant(store: string, by: string, now = Date.now()): Grant | undefined {
  const grant = readGrants(store).at(-1);
  if (!grant || grant.revoked_at !== undefined) return undefined;
  const revoked = { ...grant, revoked_at: new Date(now).toISOString(), revoked_by: by };
  writeGrant(store, revoked);
  return revoked;
}

export const GRANT_USAGE = `${NAME} rental grant USD --hours N`;

const ASK_A_PERSON = `a person can start the run on the page, or grant a budget by typing ${GRANT_USAGE}`;

function refusalOf(grant: Grant | undefined, others: GrantUse[], projected: number, now: number): string | undefined {
  if (!grant) return `no budget is granted; ${ASK_A_PERSON}`;
  if (grant.revoked_at !== undefined) return `the budget was revoked at ${grant.revoked_at}; ${ASK_A_PERSON}`;
  if (Date.parse(grant.expires_at) <= now) return `the budget expired at ${grant.expires_at}; ${ASK_A_PERSON}`;
  const left = leftOf(grant, others);
  if (projected > left)
    return `this machine projects ${usd(projected)} and ${usd(left)} is left of the ${usd(grant.amount)} granted until ${grant.expires_at}; ${ASK_A_PERSON}`;
  return undefined;
}

type Refused = { allowed: false; why: string };

const refused = ({ projected, agentCap }: Asked, name: string, why: string): Refused => ({
  allowed: false,
  why: `${name} may not rent this: its projected cost of ${usd(projected)} is over the agent cap of ${usd(agentCap)} per machine, and ${why}`,
});

// MUST KILL: type — a `RunnerOfThisStore` capability would say that one runner per store calls this, so its read and write cannot interleave with another's
function askForAnAgent(store: string, asked: Asked, name: string, now: number): Allowed {
  const { record, batch, projected, agentCap } = asked;
  const grant = readGrants(store).at(-1);
  const isReplaced = (use: GrantUse) => use.record === record && use.cost === undefined;
  const others = grant ? usesOf(store, grant.id).filter((use) => !isReplaced(use)) : [];
  const dropReplaced = () => usesNamed(store, record).forEach(dropUnsettled);
  if (agentCap > 0 && projected <= agentCap) {
    dropReplaced();
    return { allowed: true, by: "the agent cap" };
  }
  const why = refusalOf(grant, others, projected, now);
  if (why || !grant) return refused(asked, name, why ?? "no budget is granted");
  dropReplaced();
  writeUse(store, grant.id, { record, batch, started_by: name, at: new Date(now).toISOString(), reserved: projected });
  return { allowed: true, by: "the grant" };
}

export function askToRent(store: string, asked: Asked, now = Date.now()): Allowed {
  const { startedBy } = asked;
  if (startedBy.kind === "person") return { allowed: true, by: "a person" };
  try {
    return askForAnAgent(store, asked, startedBy.name, now);
  } catch (error) {
    const why = `the budget grants cannot be read: ${(error as Error).message}; ${ASK_A_PERSON}`;
    return { allowed: false, why: `${startedBy.name} may not rent this: ${why}` };
  }
}

const usesNamed = (store: string, record: string): string[] =>
  jsonIn(grantsDir(store))
    .map((path) => usePath(store, basename(path, ".json"), record))
    .filter((path) => existsSync(path));

function dropUnsettled(path: string) {
  if (readUse(path)?.cost === undefined) rmSync(path, { force: true });
}

function settleAt(path: string, cost: number) {
  const use = readUse(path);
  if (use) writeJsonAtomic(path, parse(GrantUse, { ...use, cost }, path));
}

type Warn = (message: string) => void;

function updateUses(store: string, record: string, warn: Warn, update: (path: string) => void) {
  for (const path of usesNamed(store, record))
    try {
      update(path);
    } catch (error) {
      warn(`the budget use ${path} was not updated: ${(error as Error).message}`);
    }
}

export const giveBack = (store: string, record: string, warn: Warn) => updateUses(store, record, warn, dropUnsettled);

export const settle = (store: string, record: string, cost: number, warn: Warn) =>
  updateUses(store, record, warn, (path) => settleAt(path, cost));
