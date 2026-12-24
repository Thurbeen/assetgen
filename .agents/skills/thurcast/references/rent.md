# Rented GPUs, estimates and spend

Rentals spend the person's money. Four limits apply: the switch (rentals on or off), the store ceiling, the limit of each batch, and the agent cap, which is the most one run started by an agent may be estimated to cost. Only a person turns rentals on and sets the ceiling.

## What it cost

- `thurcast status --text`: the `spend` line gives rentals on or off, what was spent, the ceiling and the agent cap; `running` lines give the cost so far of a rented stage; `machine up` lines list rented machines that still exist.
- `thurcast rental account list --text` gives each account with what it spent against its own ceiling.

## Before anything that rents

- `thurcast estimate pick ASSET ROUND DESIGN`, `thurcast estimate redo ASSET STAGE`, `thurcast estimate only ASSET STAGE` say where it would run, about how long and what it costs.
- Tell the person the estimate before you start it.
- No estimate command exists for `thurcast batch run BATCH` of a batch that was added from a file, nor for an approval with `--seed` or `--try`. From the repository's `core` folder, `node src/cli.ts run --dry-run --store STORE --batch BATCH` prints the projected cost of a queued batch and rents nothing; STORE is the `store` of `thurcast status --json`.
- A refusal that names the agent cap, the ceiling or the switch is final for you: report it with the estimate, and say that the person can start that run or change the limit. Every call of `thurcast` counts as an agent's.

## Accounts

- `thurcast rental provider list` lists the providers; `thurcast rental account list` the accounts and the state of each key.
- `thurcast rental account test ID` checks a key and rents nothing.
- Only when the person asks: `thurcast rental account add ID --provider PROVIDER [--label TEXT] [--ceiling USD]`, `thurcast rental account remove ID`, `thurcast rental account enable ID`, `thurcast rental account disable ID`. A ceiling is the person's number, never yours.
- `thurcast rental order ID...` sets the order the accounts are asked in. Change it only when asked.
- `thurcast settings set rentals off` switches rentals off. Do it at once when asked, or when a machine is forgotten: it stops new rentals and deletes nothing.
- A forgotten machine keeps costing until it is deleted. From the repository's `core` folder, `node src/cli.ts rentals watchdog --store STORE` deletes machines past their limit and reports each; tell the person and run it when they agree.
- Never read, print or ask for a key. A person stores one with `thurcast rental account key ID`, which reads it on stdin.

## After a refusal by the provider

`thurcast status --text` keeps the provider's reason on the `refused` line of the batch (no balance, a key without permission). Report it in plain words. When the cause is gone, `thurcast batch run BATCH` tries again; it needs nothing else. When no machine of the type is free, a run started with `--wait-for-gpu` asks again by itself: `status` shows it as `waiting for a machine`, and nothing is charged meanwhile. `thurcast batch run BATCH --wait-for-gpu` starts such a run, and `thurcast batch stop-waiting` ends the wait when the person no longer wants it.
