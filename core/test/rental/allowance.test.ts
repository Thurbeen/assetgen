import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Asked,
  askToRent,
  giveBack,
  giveGrant,
  GrantRefusal,
  grantState,
  revokeGrant,
  settle,
} from "../../src/rental/allowance.ts";
import { makeWorld } from "../runner/support.ts";

const NOON = Date.parse("2026-01-10T12:00:00Z");
const HOUR = 3_600_000;
const agent = { kind: "agent" as const, name: "session lantern" };
const person = { kind: "person" as const, who: "the page" };

const ask = (record: string, projected: number, more: Partial<Asked> = {}): Asked => ({
  record,
  batch: "b1",
  projected,
  startedBy: agent,
  agentCap: 0,
  ...more,
});

const storeWithGrant = async (amount = 5, hours = 8) => {
  const { store } = makeWorld();
  await giveGrant(store, { amount, hours, by: "robin", ceilingLeft: 20 }, NOON);
  return store;
};

test("without a grant an agent rents nothing over the cap, and the refusal says how a person lets it", async () => {
  const { store } = makeWorld();
  const answer = await askToRent(store, ask("m1", 1), NOON);
  assert.equal(answer.allowed, false);
  assert.match(
    (answer as { why: string }).why,
    /session lantern may not rent this: its projected cost of \$1\.0000 is over the agent cap of \$0\.0000 per machine, and no budget is granted; a person can start the run on the page, or grant a budget by typing thurcast rental grant USD --hours N$/,
  );
  assert.equal(grantState(store, NOON), undefined);
});

test("a run a person started and a run under the agent cap need no grant and use none", async () => {
  const store = await storeWithGrant();
  assert.deepEqual(await askToRent(store, ask("m1", 9, { startedBy: person }), NOON), {
    allowed: true,
    by: "a person",
  });
  assert.deepEqual(await askToRent(store, ask("m2", 0.4, { agentCap: 0.5 }), NOON), {
    allowed: true,
    by: "the agent cap",
  });
  assert.equal(grantState(store, NOON)?.left, 5);
});

test("a grant is reserved by projected cost, so machines side by side cannot pass it", async () => {
  const store = await storeWithGrant(5);
  const answers = await Promise.all([askToRent(store, ask("m1", 3), NOON), askToRent(store, ask("m2", 3), NOON)]);
  assert.deepEqual(answers.map((answer) => answer.allowed).sort(), [false, true]);
  const refused = answers.find((answer) => !answer.allowed) as { why: string };
  assert.match(refused.why, /projects \$3\.0000 and \$2\.0000 is left of the \$5\.0000 granted/);
  const state = grantState(store, NOON);
  assert.deepEqual([state?.left, state?.reserved, state?.spent], [2, 3, 0]);
  assert.deepEqual(
    state?.uses.map((use) => [use.batch, use.started_by, use.reserved]),
    [["b1", "session lantern", 3]],
  );
});

test("asking again for the same record replaces its reservation, and one given back frees it", async () => {
  const store = await storeWithGrant(5);
  for (const _attempt of [1, 2, 3]) assert.equal((await askToRent(store, ask("m1", 4), NOON)).allowed, true);
  assert.equal(grantState(store, NOON)?.left, 1);
  assert.equal((await askToRent(store, ask("m1", 1.5), NOON)).allowed, true);
  assert.equal(grantState(store, NOON)?.left, 3.5, "another GPU type and price replaces the amount");
  await giveBack(store, "m1", assert.fail);
  assert.equal(grantState(store, NOON)?.left, 5);
  assert.deepEqual(grantState(store, NOON)?.uses, []);
});

test("a use settles at its real cost, the same answer however often it is settled, and is not given back", async () => {
  const store = await storeWithGrant(5);
  await askToRent(store, ask("m1", 3), NOON);
  await settle(store, "m1", 1.25, assert.fail);
  await settle(store, "m1", 1.25, assert.fail);
  await giveBack(store, "m1", assert.fail);
  const state = grantState(store, NOON);
  assert.deepEqual([state?.left, state?.reserved, state?.spent], [3.75, 0, 1.25]);
  assert.equal(state?.uses[0]?.cost, 1.25);
});

test("an expired, a used up and a revoked grant allow no new machine, and each says why", async () => {
  const expired = await storeWithGrant(5, 1);
  assert.equal(grantState(expired, NOON + 2 * HOUR)?.standing, "expired");
  assert.match(
    ((await askToRent(expired, ask("m1", 1), NOON + 2 * HOUR)) as { why: string }).why,
    /the budget expired at/,
  );

  const usedUp = await storeWithGrant(2);
  await askToRent(usedUp, ask("m1", 2), NOON);
  assert.equal(grantState(usedUp, NOON)?.standing, "used up");
  assert.equal((await askToRent(usedUp, ask("m2", 0.5), NOON)).allowed, false);

  const revoked = await storeWithGrant(5);
  await revokeGrant(revoked, "robin", NOON + HOUR);
  assert.equal(grantState(revoked, NOON + HOUR)?.standing, "revoked");
  assert.match(
    ((await askToRent(revoked, ask("m1", 1), NOON + HOUR)) as { why: string }).why,
    /the budget was revoked at/,
  );
});

test("a machine reserved before a revoke still settles, so a running machine ends under its own limit", async () => {
  const store = await storeWithGrant(5);
  await askToRent(store, ask("m1", 3), NOON);
  await revokeGrant(store, "robin", NOON + HOUR);
  await settle(store, "m1", 2, assert.fail);
  assert.equal(grantState(store, NOON + HOUR)?.spent, 2);
});

test("a grant needs an amount, an expiry and a store ceiling, and is never above what is left of it", async () => {
  const { store } = makeWorld();
  const refused = (asked: Parameters<typeof giveGrant>[1], message: RegExp) =>
    assert.throws(
      () => giveGrant(store, asked, NOON),
      (error: unknown) => error instanceof GrantRefusal && message.test(error.message),
    );
  refused({ amount: 0, hours: 8, by: "robin", ceilingLeft: 20 }, /an amount in USD above 0/);
  refused({ amount: 5, hours: 0, by: "robin", ceilingLeft: 20 }, /needs an expiry/);
  refused({ amount: 5, hours: 8, by: "robin", ceilingLeft: null }, /no rental ceiling/);
  refused({ amount: 5, hours: 8, by: "robin", ceilingLeft: 3 }, /above the \$3\.0000 left of the store ceiling/);
  assert.equal(grantState(store, NOON), undefined);
});

test("a new grant ends the one before it: budgets do not add up", async () => {
  const store = await storeWithGrant(5);
  await giveGrant(store, { amount: 2, hours: 1, by: "robin", ceilingLeft: 20 }, NOON + HOUR);
  const state = grantState(store, NOON + HOUR);
  assert.deepEqual([state?.amount, state?.left, state?.standing], [2, 2, "active"]);
});

const ALLOWANCE = join(import.meta.dirname, "..", "..", "src", "rental", "allowance.ts");

function inAnotherProcess(verb: "settle" | "giveBack", store: string, records: string[]): Promise<number | null> {
  const each =
    verb === "settle" ? "settle(store, record, 0.5, console.error)" : "giveBack(store, record, console.error)";
  const script = `import { ${verb} } from ${JSON.stringify(ALLOWANCE)};
const [store, ...records] = process.argv.slice(1);
for (const record of records) ${each};`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, store, ...records], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  return new Promise((resolve) => child.once("exit", resolve));
}

async function storeWithUses(records: string[]) {
  const store = await storeWithGrant(5);
  for (const record of records) askToRent(store, ask(record, 0.01), NOON);
  return store;
}

const MANY = Array.from({ length: 150 }, (_, n) => `m${n}`);

test("processes that give the same uses back at once all finish, and every use is gone", async () => {
  const store = await storeWithUses(MANY);
  const ended = await Promise.all([1, 2, 3, 4].map(() => inAnotherProcess("giveBack", store, MANY)));
  assert.deepEqual(ended, [0, 0, 0, 0]);
  assert.deepEqual(grantState(store, NOON)?.uses, []);
});

test("processes that settle uses while others give them back all finish, and leave no broken use", async () => {
  const store = await storeWithUses(MANY);
  const verbs = ["settle", "giveBack", "settle", "giveBack"] as const;
  assert.deepEqual(await Promise.all(verbs.map((verb) => inAnotherProcess(verb, store, MANY))), [0, 0, 0, 0]);
  assert.equal(grantState(store, NOON)?.reserved, 0);
  assert.ok(grantState(store, NOON)?.uses.every(({ cost }) => cost === 0.5));
});

test("a use whose file is gone settles and is given back as done", async () => {
  const store = await storeWithUses(["m1"]);
  giveBack(store, "m1", assert.fail);
  giveBack(store, "m1", assert.fail);
  settle(store, "m1", 0.5, assert.fail);
  assert.deepEqual(grantState(store, NOON)?.uses, []);
});

test("a use that cannot be read is named in a warning, and the other uses still settle", async () => {
  const store = await storeWithUses(["m1", "m2"]);
  const { id } = grantState(store, NOON) as { id: string };
  const broken = join(store, "_pipeline", "rentals", "grants", `${id}.uses`, "m1.json");
  writeFileSync(broken, "{");
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  settle(store, "m1", 0.5, warn);
  giveBack(store, "m1", warn);
  settle(store, "m2", 0.5, warn);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((message) => message.includes("m1.json")));
  const answer = askToRent(store, ask("m3", 0.1), NOON);
  assert.match((answer as { why: string }).why, /m1\.json/);
});

test("a person is asked nothing of grants that cannot be read", async () => {
  const store = await storeWithGrant();
  const { id } = grantState(store, NOON) as { id: string };
  writeFileSync(join(store, "_pipeline", "rentals", "grants", `${id}.json`), "{");
  assert.equal(askToRent(store, ask("m1", 1, { startedBy: person }), NOON).allowed, true);
  assert.equal(askToRent(store, ask("m1", 0.1, { agentCap: 5 }), NOON).allowed, false);
});
