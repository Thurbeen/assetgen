import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { userInfo } from "node:os";
import { NAME } from "../../core/src/compat.ts";
import { usd } from "../../core/src/estimate.ts";
import { type Grant, GrantRefusal, giveGrant, MAX_GRANT_HOURS, revokeGrant } from "../../core/src/rental/allowance.ts";
import { changeRentals, setRentalsEnabled } from "../../core/src/rental/settings.ts";
import { rentalsReport } from "../../core/src/rentals-report.ts";
import type { Scope } from "./api.ts";
import type { Command } from "./cli.ts";
import { Refused } from "./review.ts";
import { storeOf } from "./scope.ts";

type Call = Parameters<Command["run"]>[0];

const NOT_A_PERSON = "only a person types this, in a terminal of their own";

export function refuseUnlessTyped({ env }: Scope, session: string | undefined, hint = "") {
  const sign = env.FLEET_TASK
    ? `it runs inside Fleet Task ${env.FLEET_TASK}`
    : session
      ? `it names the session ${session}`
      : !process.stdin.isTTY || !process.stdout.isTTY
        ? "its input or output is not a terminal"
        : undefined;
  if (sign) throw new Refused(403, `${NOT_A_PERSON}: ${sign}; nothing changed${hint}`);
}

async function typedAgain(what: string, word: string) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const typed = (await terminal.question(`${what}\nType ${word} to confirm: `)).trim();
    if (typed !== word) throw new Refused(409, `not confirmed: ${word} was not typed; nothing changed`);
  } finally {
    terminal.close();
  }
}

const AMOUNT = /^[0-9]{1,7}(\.[0-9]{1,4})?$/;

const numberIn = (text: string | undefined, what: string): number => {
  if (text === undefined || !AMOUNT.test(text)) throw new Refused(400, `${what}, as in 5 or 2.50`);
  return Number(text);
};

const who = () => `${userInfo().username}, in a terminal`;

export const SETTING_CHANGES = join("_pipeline", "rental-setting-changes.jsonl");

function noteSetting(store: string, setting: string, value: boolean | number) {
  const change = { at: new Date().toISOString(), by: who(), setting, value };
  appendFileSync(join(store, SETTING_CHANGES), `${JSON.stringify(change)}\n`);
}

type Asked<Result> = { what: string; word: string; change: () => Result };

async function asAPerson<Result>(call: Call, ask: (store: string) => Asked<Result>) {
  const scope = call.scope();
  refuseUnlessTyped(scope, call.values.session);
  const { what, word, change } = ask(storeOf(scope));
  await typedAgain(what, word);
  try {
    return change();
  } catch (error) {
    if (error instanceof GrantRefusal) throw new Refused(409, error.message);
    throw error;
  }
}

function ceilingLeft(store: string): number | null {
  const { ceiling, spent } = rentalsReport(store);
  return ceiling === null ? null : ceiling - spent;
}

function grantAsked(store: string, text: string | undefined, hoursText: string | undefined): Asked<Grant> {
  const amount = numberIn(text, "the budget is an amount in USD above 0");
  const hours = numberIn(hoursText, `a grant needs an expiry: --hours N, above 0 and at most ${MAX_GRANT_HOURS}`);
  if (amount <= 0) throw new Refused(400, "the budget is an amount in USD above 0");
  if (hours <= 0 || hours > MAX_GRANT_HOURS)
    throw new Refused(400, `--hours is above 0 and at most ${MAX_GRANT_HOURS}`);
  const left = ceilingLeft(store);
  if (left === null)
    throw new Refused(409, `the store has no ceiling: set one first with ${NAME} rental ceiling USD; nothing changed`);
  if (amount > left)
    throw new Refused(409, `${usd(amount)} is above the ${usd(left)} left of the store ceiling; nothing changed`);
  return {
    what: `Agents may then start runs that rent machines for up to ${usd(amount)} in all, during ${hours} hours, without asking you.`,
    word: text as string,
    change: () => giveGrant(store, { amount, hours, by: who(), ceilingLeft: ceilingLeft(store) }),
  };
}

const TYPED =
  "only a person types it, in a terminal, and confirms by typing a word again; it is refused inside a Fleet Task, with --session and without a terminal";

export const PERSON_COMMANDS: Record<string, Command> = {
  "rental grant": {
    usage: "rental grant USD",
    help: `grant agents a budget for rented machines: --hours N until it expires, at most ${MAX_GRANT_HOURS}; never above what is left of the store ceiling; a new grant ends the one before; ${TYPED}`,
    run: (call) => asAPerson(call, (store) => grantAsked(store, call.args[0], call.values.hours)),
    line: ({ amount, expires_at }: Grant) =>
      `agents may rent for up to ${usd(amount)} until ${expires_at}; revoke it with: ${NAME} rental revoke`,
  },
  "rental revoke": {
    usage: "rental revoke",
    help: `end the budget granted to agents now: no new machine is rented under it, and a machine that runs ends under its batch limit; ${TYPED}`,
    run: (call) =>
      asAPerson(call, (store) => ({
        what: "The budget granted to agents ends now.",
        word: "revoke",
        change: () => ({ revoked: revokeGrant(store, who())?.id ?? null }),
      })),
    line: ({ revoked }: { revoked: string | null }) =>
      revoked ? `budget ${revoked} revoked` : "no budget was granted",
  },
  "rental on": {
    usage: "rental on",
    help: `switch rentals on for this store; ${TYPED}. Off is: ${NAME} settings set rentals off`,
    run: (call) =>
      asAPerson(call, (store) => ({
        what: "Runs may then rent machines, within the ceiling and the limits.",
        word: "on",
        change: () => {
          setRentalsEnabled(store, true);
          noteSetting(store, "enabled", true);
          return { enabled: true };
        },
      })),
    line: () => "rentals are on",
  },
  "rental ceiling": {
    usage: "rental ceiling USD",
    help: `set the most this store may spend on rented machines in all, above 0; ${TYPED}`,
    run: (call) =>
      asAPerson(call, (store) => {
        const [text] = call.args;
        const ceiling = numberIn(text, "the ceiling is an amount in USD above 0");
        if (ceiling <= 0) throw new Refused(400, "the ceiling is an amount in USD above 0");
        return {
          what: `The store may then spend up to ${usd(ceiling)} on rented machines in all.`,
          word: text as string,
          change: () => {
            changeRentals(store, (rentals) => ({ ...rentals, ceiling }));
            noteSetting(store, "ceiling", ceiling);
            return { ceiling };
          },
        };
      }),
    line: ({ ceiling }: { ceiling: number }) => `the store ceiling is ${usd(ceiling)}`,
  },
  "rental agent-cap": {
    usage: "rental agent-cap USD",
    help: `set the most one machine may be projected to cost when an agent starts the run with no budget granted; 0 means an agent rents nothing without a budget; ${TYPED}`,
    run: (call) =>
      asAPerson(call, (store) => {
        const [text] = call.args;
        const agentCap = numberIn(text, "the agent cap is an amount in USD, 0 or more");
        return {
          what: `An agent may then rent, without asking and without a budget, any machine projected to cost up to ${usd(agentCap)}.`,
          word: text as string,
          change: () => {
            changeRentals(store, (rentals) => ({ ...rentals, agentCap }));
            noteSetting(store, "agentCap", agentCap);
            return { agentCap };
          },
        };
      }),
    line: ({ agentCap }: { agentCap: number }) => `the agent cap is ${usd(agentCap)} per machine`,
  },
};
