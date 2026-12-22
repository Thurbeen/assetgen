import { choose, controlled } from "./fleet-control.ts";

type KeyState = "stored" | "absent" | "unavailable" | "unknown";

export type RentalAccountView = {
  id: string;
  provider: string;
  label: string;
  baseUrl: string | null;
  ceiling: number | null;
  enabled: boolean;
  key: KeyState;
  spent: number;
};

export type RentalPageState = {
  cli: string;
  keychainService: string;
  file: string;
  enabled: boolean;
  ceiling: number | null;
  agentCap: number;
  spent: number;
  providers: { id: string; label: string; baseUrl: string }[];
  order: string[];
  accounts: RentalAccountView[];
};

type Door = "file" | "cli" | "api";

const DOORS: [Door, string][] = [
  ["file", "File"],
  ["cli", "CLI"],
  ["api", "API"],
];

const KEY_TEXT: Record<KeyState, string> = {
  stored: "key saved",
  absent: "no key yet",
  unavailable: "no keychain: secret-tool is not installed",
  unknown: "the keychain did not answer",
};

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (amount: number) => `$${amount.toFixed(2)}`;
const ordinal = (n: number) => ["first", "second", "third"][n] ?? `number ${n + 1}`;

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let refresh: () => void = () => {};
let loaded: RentalPageState | undefined;
let door: Door = "file";

export function initRental(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  refresh: () => void;
}) {
  ({ base, refresh } = options);
  notify = options.toast;
}

export async function loadRental(force: boolean) {
  if (loaded && !force) return;
  const res = await fetch(`${base}/api/settings/rental`);
  if (res.ok) loaded = (await res.json()) as RentalPageState;
}

export function accountAsked(named: string | undefined): string | undefined {
  if (!loaded) return undefined;
  if (named && named !== "any") return named;
  return loaded.accounts.find((account) => account.enabled && account.key === "stored")?.id;
}

const fact = (k: string, v: string, note: string) =>
  `<div class="pf-fact"><span>${esc(k)}</span><b>${v}</b><small>${note}</small></div>`;

function accountRow(account: RentalAccountView, index: number, count: number, canAct: boolean): string {
  const off = canAct ? "" : " disabled";
  const toggle = (["off", "on"] as const)
    .map(
      (value) =>
        `<button type="button" class="pf-pill" data-action="rental-${value === "on" ? "enable" : "disable"}" aria-pressed="${account.enabled === (value === "on")}"${off}>${value === "on" ? "On" : "Off"}</button>`,
    )
    .join("");
  const asked =
    index === 0 ? "Asked first" : `Asked ${ordinal(index)}, when the ones before refuse or are at their ceiling`;
  const budget = `${usd(account.spent)} spent${account.ceiling === null ? ", only the store ceiling applies" : ` of its own ceiling ${usd(account.ceiling)}`}`;
  return `<tr class="pf-row" data-account="${esc(account.id)}">
<th scope="row"><b>${esc(account.label)}</b><small class="mono">${esc(account.id)}</small></th>
<td><span class="mono">${esc(account.provider)}</span> · ${esc(KEY_TEXT[account.key])}
<div class="rental-key"><input type="password" class="mono" autocomplete="off" aria-label="Key for ${esc(account.label)}" placeholder="Paste a key"${off}>
<button type="button" class="btn ghost" data-action="rental-key"${off}>Save key</button>
<button type="button" class="btn ghost" data-action="rental-test"${account.key === "stored" && canAct ? "" : " disabled"}>Test</button></div></td>
<td><div class="pf-pills" role="group" aria-label="${esc(account.label)} enabled">${toggle}</div></td>
<td class="pf-note"><span>${asked}. ${budget}.${account.enabled ? "" : " Rents nothing while off."}</span>
<div class="rental-row-actions">
<button type="button" class="btn ghost" data-action="rental-up" aria-label="Ask ${esc(account.label)} earlier"${index === 0 ? " disabled" : off}>Earlier</button>
<button type="button" class="btn ghost" data-action="rental-down" aria-label="Ask ${esc(account.label)} later"${index === count - 1 ? " disabled" : off}>Later</button>
<button type="button" class="btn ghost" data-action="rental-ceiling"${off}>Ceiling</button>
<button type="button" class="btn ghost" data-action="rental-remove"${off}>Remove</button></div></td></tr>`;
}

function doors(state: RentalPageState): Record<Door, string> {
  const { cli } = state;
  const first = state.accounts[0]?.id ?? "main";
  const accounts = state.accounts
    .map(
      (a) =>
        `      { "id": "${a.id}", "provider": "${a.provider}", "label": "${a.label}", "enabled": ${a.enabled}${a.ceiling === null ? "" : `, "ceiling": ${a.ceiling}`} }`,
    )
    .join(",\n");
  return {
    file: `# ${state.file}, version 3\n{ "rentals": {\n    "enabled": ${state.enabled}, "ceiling": ${state.ceiling ?? "null"}, "agentCap": ${state.agentCap},\n    "order": ${JSON.stringify(state.order)},\n    "accounts": [\n${accounts}\n    ] } }\n\n# keys are never in a file: one OS keychain entry per account\n#   service ${state.keychainService} kind rental-account provider <provider> account <id>`,
    cli: `${cli} rental provider list\n${cli} rental account list\n${cli} rental account add spare --provider runpod --label Spare\n${cli} rental account key spare      # reads the key on stdin\n${cli} rental account test spare     # checks the key; rents nothing\n${cli} rental account enable|disable|remove ${first}\n${cli} rental order ${state.order.join(" ")}\n${cli} settings set rentals off      # an agent may switch off, never on`,
    api: `GET  ${base}/api/settings/rental\nPOST ${base}/api/settings/rental/accounts        { id, provider, label?, baseUrl?, ceiling? }\nPOST ${base}/api/settings/rental/accounts/ID/key | test | enable | disable | remove | ceiling\nPOST ${base}/api/settings/rental/order           { "order": [ids] }\nPOST ${base}/api/settings/rentals                # the switch; a person on this page only`,
  };
}

export function accountSpend(): string {
  if (!loaded?.accounts.length) return "";
  const row = (account: RentalAccountView) =>
    `<li data-account="${esc(account.id)}"><span class="ellipsis"><b>${esc(account.label)}</b> <span class="mono">${esc(account.provider)}</span></span><span class="mono">${usd(account.spent)} spent${account.ceiling === null ? "" : ` of ${usd(account.ceiling)}`}</span><span class="badge ${account.enabled ? "s-running" : "s-done"}">${account.enabled ? "on" : "off"}</span></li>`;
  return `<section class="card account-spend" aria-label="Spend per account">
    <div class="label">Spend per account${loaded.enabled ? "" : ` <span class="mono note">rentals off</span>`}</div>
    <ul class="rental-list">${loaded.accounts.map(row).join("")}</ul>
  </section>`;
}

export function rentalBody(canAct: boolean): string {
  const state = loaded;
  if (!state) return `<p class="muted" role="status">Loading GPU rental…</p>`;
  const off = canAct ? "" : " disabled";
  const shown = doors(state)[door];
  const renting = `${state.enabled ? "on" : "off"} <button type="button" class="btn ${state.enabled ? "ghost" : "approve"}" data-action="settings-rentals" data-enabled="${!state.enabled}"${off}>${state.enabled ? "Turn off" : "Turn on"}</button>`;
  const providers = state.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join("");
  return `<section class="pf-page rental-page" aria-label="GPU rental">
<div class="pf-head"><div><p class="pf-writes mono">writes ${esc(state.file)}; keys go to the OS keychain</p><h2>GPU rental</h2>
<p class="pf-lead">Where rented GPUs come from. A provider is an adapter behind one interface; an account is one key at a provider. Several accounts of the same provider are fine.</p></div></div>
<div class="pf-facts">${fact("Renting", renting, "only a person turns it on; nothing is rented without a ceiling")}${fact(
    "Providers",
    esc(state.providers.map((p) => p.id).join(", ")),
    "an adapter is one file that passes the provider contract tests",
  )}${fact(
    "Store ceiling",
    `${state.ceiling === null ? "not set" : usd(state.ceiling)}, ${usd(state.spent)} spent`,
    "the total over every account; an account may have a lower one",
  )}</div>
<div class="pf-table-wrap"><table class="pf-table"><thead><tr><th scope="col">Account</th><th scope="col">Provider and key</th><th scope="col">Enabled</th><th scope="col">Order and budget</th></tr></thead>
<tbody>${state.accounts.map((a, i) => accountRow(a, i, state.accounts.length, canAct)).join("")}</tbody></table></div>
<form class="rental-add" data-form="rental-add" aria-label="Add an account">
<label>Id <input name="id" class="mono" required pattern="[A-Za-z0-9][A-Za-z0-9._+\\-]*"${off}></label>
<label>Provider <select name="provider"${off}>${providers}</select></label>
<label>Label <input name="label"${off}></label>
<label>API URL <input name="baseUrl" class="mono" placeholder="the provider's own"${off}></label>
<button type="button" class="btn" data-action="rental-add"${off}>Add account</button></form>
<section class="pf-doors" aria-label="The same page for an agent"><div class="pf-doors-bar"><h3>The same page for an agent</h3>${DOORS.map(
    ([id, label]) =>
      `<button type="button" class="pf-door" data-action="rental-door" data-door="${id}" aria-pressed="${door === id}">${label}</button>`,
  ).join("")}</div><pre class="mono">${esc(shown)}</pre></section></section>`;
}

async function act(path: string, body: unknown, done: string) {
  const res = await controlled(`${base}/api/settings/rental/${path}`, { body });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) return notify(data.error ?? `Refused: ${res.status}`, "error");
  notify(data.message ?? done);
  await loadRental(true);
  refresh();
}

function move(id: string, by: number) {
  const order = [...(loaded?.order ?? [])];
  const at = order.indexOf(id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= order.length) return;
  [order[at], order[to]] = [order[to] as string, order[at] as string];
  void act("order", { order }, "Order saved");
}

async function setCeiling(account: RentalAccountView) {
  const asked = await choose(
    `<h3>Ceiling of ${esc(account.label)}</h3><p>The most this account may spend, in USD. Leave it empty for only the store ceiling.</p><label>USD <input name="ceiling" type="number" min="0" step="any" value="${account.ceiling ?? ""}"></label>`,
    "Save",
  );
  if (!asked) return;
  const value = (asked.elements.namedItem("ceiling") as HTMLInputElement | null)?.value.trim() ?? "";
  void act(
    `accounts/${encodeURIComponent(account.id)}/ceiling`,
    { ceiling: value ? Number(value) : null },
    "Ceiling saved",
  );
}

async function removeAccount(account: RentalAccountView) {
  const sure = await choose(
    `<h3>Remove ${esc(account.label)}?</h3><p>Its own key is cleared from the keychain. An account with an instance not deleted on record, or one that serves the key from before accounts, cannot be removed.</p>`,
    "Remove",
  );
  if (sure) void act(`accounts/${encodeURIComponent(account.id)}/remove`, {}, "Account removed");
}

function addAccount(target: HTMLElement) {
  const form = target.closest<HTMLFormElement>("form");
  if (!form?.reportValidity()) return;
  const value = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() ?? "";
  void act(
    "accounts",
    {
      id: value("id"),
      provider: value("provider"),
      ...(value("label") ? { label: value("label") } : {}),
      ...(value("baseUrl") ? { baseUrl: value("baseUrl") } : {}),
    },
    "Account added",
  );
}

export function handleRentalAction(action: string | undefined, target: HTMLElement): boolean {
  if (!action?.startsWith("rental-")) return false;
  if (action === "rental-door") {
    door = (target.closest<HTMLElement>("[data-door]")?.dataset.door as Door | undefined) ?? "file";
    refresh();
    return true;
  }
  if (action === "rental-add") {
    addAccount(target);
    return true;
  }
  const row = target.closest<HTMLElement>("[data-account]");
  const account = loaded?.accounts.find((each) => each.id === row?.dataset.account);
  if (!row || !account) return false;
  const path = `accounts/${encodeURIComponent(account.id)}`;
  if (action === "rental-key") {
    const input = row.querySelector<HTMLInputElement>('input[type="password"]');
    if (!input?.value.trim()) notify("Paste the key first.", "error");
    else void act(`${path}/key`, { key: input.value }, "Key saved to the keychain").then(() => (input.value = ""));
  } else if (action === "rental-test") void act(`${path}/test`, {}, "The key works");
  else if (action === "rental-enable") void act(`${path}/enable`, {}, `${account.label} is on`);
  else if (action === "rental-disable") void act(`${path}/disable`, {}, `${account.label} is off`);
  else if (action === "rental-up") move(account.id, -1);
  else if (action === "rental-down") move(account.id, 1);
  else if (action === "rental-ceiling") void setCeiling(account);
  else if (action === "rental-remove") void removeAccount(account);
  else return false;
  return true;
}
