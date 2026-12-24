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

function refuseUnlessTyped({ env, agentTask }: Scope, session: string | undefined) {
  const sign = env.FLEET_TASK
    ? `it runs inside Fleet Task ${env.FLEET_TASK}`
    : session
      ? `it names the session ${session}`
      : !process.stdin.isTTY || !process.stdout.isTTY
        ? "it does not run in a terminal"
        : undefined;
  if (sign) throw new Refused(403, `${NOT_A_PERSON}: ${sign}; refused for ${agentTask ?? "this caller"}`);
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

const amountIn = (text: string | undefined, what: string): number => {
  if (text === undefined || !/^[0-9]+(\.[0-9]+)?$/.test(text))
    throw new Refused(400, `${what} is an amount in USD, as in 5 or 2.50`);
  return Number(text);
};

const who = () => `${userInfo().username}, in a terminal`;

async function asAPerson<Result>(call: Call, what: string, word: string, change: (store: string) => Result) {
  const scope = call.scope();
  refuseUnlessTyped(scope, call.values.session);
  await typedAgain(what, word);
  try {
    return change(storeOf(scope));
  } catch (error) {
    if (error instanceof GrantRefusal) throw new Refused(409, error.message);
    throw error;
  }
}

const TYPED =
  "only a person types it, in a terminal, and confirms by typing a word again; it is refused inside a Fleet Task, with --session and without a terminal";

export const PERSON_COMMANDS: Record<string, Command> = {
  "rental grant": {
    usage: "rental grant USD",
    help: `grant agents a budget for rented machines: --hours N until it expires, at most ${MAX_GRANT_HOURS}; never above what is left of the store ceiling; a new grant ends the one before; ${TYPED}`,
    run: (call) => {
      const [text] = call.args;
      const amount = amountIn(text, "the budget");
      if (!/^[0-9]+(\.[0-9]+)?$/.test(call.values.hours ?? ""))
        throw new Refused(400, `a grant needs an expiry: --hours N, at most ${MAX_GRANT_HOURS}`);
      const hours = Number(call.values.hours);
      const { ceiling, spent } = rentalsReport(storeOf(call.scope()));
      return asAPerson(
        call,
        `Agents may then start runs that rent machines for up to ${usd(amount)} in all, during ${hours} hours, without asking you.`,
        text as string,
        (store) =>
          giveGrant(store, { amount, hours, by: who(), ceilingLeft: ceiling === null ? null : ceiling - spent }),
      );
    },
    line: ({ amount, expires_at }: Grant) =>
      `agents may rent for up to ${usd(amount)} until ${expires_at}; revoke it with: ${NAME} rental revoke`,
  },
  "rental revoke": {
    usage: "rental revoke",
    help: `end the budget granted to agents now: no new machine is rented under it, and a machine that runs ends under its batch limit; ${TYPED}`,
    run: (call) =>
      asAPerson(call, "The budget granted to agents ends now.", "revoke", (store) => ({
        revoked: revokeGrant(store, who())?.id ?? null,
      })),
    line: ({ revoked }: { revoked: string | null }) =>
      revoked ? `budget ${revoked} revoked` : "no budget was granted",
  },
  "rental on": {
    usage: "rental on",
    help: `switch rentals on for this store; ${TYPED}. Off is: ${NAME} settings set rentals off`,
    run: (call) =>
      asAPerson(call, "Runs may then rent machines, within the ceiling and the limits.", "on", (store) => {
        setRentalsEnabled(store, true);
        return { enabled: true };
      }),
    line: () => "rentals are on",
  },
  "rental ceiling": {
    usage: "rental ceiling USD",
    help: `set the most this store may spend on rented machines in all; ${TYPED}`,
    run: (call) => {
      const [text] = call.args;
      const ceiling = amountIn(text, "the ceiling");
      return asAPerson(
        call,
        `The store may then spend up to ${usd(ceiling)} on rented machines in all.`,
        text as string,
        (store) => {
          changeRentals(store, (rentals) => ({ ...rentals, ceiling }));
          return { ceiling };
        },
      );
    },
    line: ({ ceiling }: { ceiling: number }) => `the store ceiling is ${usd(ceiling)}`,
  },
  "rental agent-cap": {
    usage: "rental agent-cap USD",
    help: `set the most one machine may be projected to cost when an agent starts the run, with no budget granted; ${TYPED}`,
    run: (call) => {
      const [text] = call.args;
      const agentCap = amountIn(text, "the agent cap");
      return asAPerson(
        call,
        `An agent may then rent, without asking and without a budget, any machine projected to cost up to ${usd(agentCap)}.`,
        text as string,
        (store) => {
          changeRentals(store, (rentals) => ({ ...rentals, agentCap }));
          return { agentCap };
        },
      );
    },
    line: ({ agentCap }: { agentCap: number }) => `the agent cap is ${usd(agentCap)} per machine`,
  },
};
