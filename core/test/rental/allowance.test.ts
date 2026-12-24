import assert from "node:assert/strict";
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

test("without a grant an agent rents nothing over the cap, and the refusal names the command a person types", async () => {
  const { store } = makeWorld();
  const answer = await askToRent(store, ask("m1", 1), NOON);
  assert.equal(answer.allowed, false);
  assert.match(
    (answer as { why: string }).why,
    /session lantern may not rent this: its projected cost of \$1\.0000 is over the agent cap of \$0\.0000 per run, and no budget is granted; a person can grant a budget with: thurcast rental grant USD --hours N/,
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
  await giveBack(store, "m1");
  assert.equal(grantState(store, NOON)?.left, 5);
  assert.deepEqual(grantState(store, NOON)?.uses, []);
});

test("a use settles at its real cost, the same answer however often it is settled, and is not given back", async () => {
  const store = await storeWithGrant(5);
  await askToRent(store, ask("m1", 3), NOON);
  await settle(store, "m1", 1.25);
  await settle(store, "m1", 1.25);
  await giveBack(store, "m1");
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
  await settle(store, "m1", 2);
  assert.equal(grantState(store, NOON + HOUR)?.spent, 2);
});

test("a grant needs an amount, an expiry and a store ceiling, and is never above what is left of it", async () => {
  const { store } = makeWorld();
  const refused = (asked: Parameters<typeof giveGrant>[1], message: RegExp) =>
    assert.rejects(
      giveGrant(store, asked, NOON),
      (error) => error instanceof GrantRefusal && message.test(error.message),
    );
  await refused({ amount: 0, hours: 8, by: "robin", ceilingLeft: 20 }, /an amount in USD above 0/);
  await refused({ amount: 5, hours: 0, by: "robin", ceilingLeft: 20 }, /needs an expiry/);
  await refused({ amount: 5, hours: 8, by: "robin", ceilingLeft: null }, /no rental ceiling/);
  await refused({ amount: 5, hours: 8, by: "robin", ceilingLeft: 3 }, /above the \$3\.0000 left of the store ceiling/);
  assert.equal(grantState(store, NOON), undefined);
});

test("a new grant ends the one before it: budgets do not add up", async () => {
  const store = await storeWithGrant(5);
  await giveGrant(store, { amount: 2, hours: 1, by: "robin", ceilingLeft: 20 }, NOON + HOUR);
  const state = grantState(store, NOON + HOUR);
  assert.deepEqual([state?.amount, state?.left, state?.standing], [2, 2, "active"]);
});
