import { type Doors, doorsPanel } from "./capabilities.ts";
import { choose, controlled } from "./ask.ts";
import { readShared } from "./requests.ts";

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

const KEY_TEXT: Record<KeyState, string> = {
  stored: "key saved",
  absent: "no key yet",
  unavailable: "no keychain: secret-tool is not installed",
  unknown: "the keychain did not answer",
};

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (amount: number) => `$${amount.toFixed(2)}`;

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let refresh: () => void = () => {};
let loaded: RentalPageState | undefined;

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
  const res = await readShared(`${base}/api/settings/rental`);
  if (res.ok) loaded = (await res.json()) as RentalPageState;
}

export function accountAsked(named: string | undefined): string | undefined {
  if (!loaded) return undefined;
  if (named && named !== "any") return named;
  return loaded.accounts.find((account) => account.enabled && account.key === "stored")?.id;
}

const toggle = (on: boolean, label: string, action: string, extra: string) =>
  `<button type="button" class="toggle" role="switch" aria-checked="${on}" aria-label="${esc(label)}" data-action="${action}"${extra}></button>`;

const initial = (label: string) => esc(label.trim().charAt(0).toUpperCase() || "?");

function accountRow(account: RentalAccountView, index: number, count: number, canAct: boolean): string {
  const off = canAct ? "" : " disabled";
  const budget =
    account.ceiling === null ? `${usd(account.spent)} spent` : `${usd(account.spent)} of ${usd(account.ceiling)}`;
  return `<li class="rental-account" data-account="${esc(account.id)}">
<span class="avatar" aria-hidden="true">${initial(account.label)}</span>
<div class="rental-account-name"><b>${esc(account.label)}</b><span class="dim">${esc(account.provider)} · ${esc(KEY_TEXT[account.key])} · ${budget}</span></div>
${toggle(account.enabled, `${account.label} enabled`, account.enabled ? "rental-disable" : "rental-enable", off)}
<details class="row-menu rental-row-actions"><summary class="btn ghost icon" aria-label="More for ${esc(account.label)}: key, test, ceiling, order, remove" title="More for ${esc(account.label)}">⋯</summary><div class="row-menu-list">
<button type="button" class="btn ghost" data-action="rental-key"${off}>Paste a key</button>
<button type="button" class="btn ghost" data-action="rental-test"${account.key === "stored" && canAct ? "" : " disabled"}>Test the key</button>
<button type="button" class="btn ghost" data-action="rental-up" aria-label="Ask ${esc(account.label)} earlier"${index === 0 ? " disabled" : off}>Ask earlier</button>
<button type="button" class="btn ghost" data-action="rental-down" aria-label="Ask ${esc(account.label)} later"${index === count - 1 ? " disabled" : off}>Ask later</button>
<button type="button" class="btn ghost" data-action="rental-ceiling"${off}>Change its ceiling</button>
<button type="button" class="btn ghost" data-action="rental-remove"${off}>Remove ${esc(account.label)}</button></div></details></li>`;
}

function doors(state: RentalPageState): Doors {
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
    api: `GET  ${base}/api/settings/rental\nPOST ${base}/api/settings/rental/accounts        { id, provider, label?, baseUrl?, ceiling? }\nPOST ${base}/api/settings/rental/accounts/ID/key | test | enable | disable | remove | ceiling\nPOST ${base}/api/settings/rental/order           { "order": [ids] }\nPOST ${base}/api/settings/rentals                { enabled } or { ceiling }  # on, and the ceiling: a person on this page only`,
  };
}

function standing(state: RentalPageState): string {
  if (!state.enabled) return "Renting is off. Nothing is rented and nothing is spent.";
  if (state.ceiling === null) return "Renting is on, but nothing is rented until a ceiling is set.";
  return `Renting is on, up to ${usd(state.ceiling)} over every account.`;
}

function spend(state: RentalPageState, off: string): string {
  const share =
    state.ceiling === null ? 0 : state.ceiling > 0 ? Math.min(100, (state.spent / state.ceiling) * 100) : 100;
  return `<div class="set-panel rental-spend"><h3 class="set-label">Spent on rentals</h3>
<p class="rental-money"><span class="money">${usd(state.spent)}</span><span class="dim">${state.ceiling === null ? "no ceiling set" : `of a ${usd(state.ceiling)} ceiling`}</span></p>
<div class="meter" role="img" aria-label="${Math.round(share)}% of the ceiling spent"><span style="width:${share.toFixed(1)}%"></span></div>
<button type="button" class="btn approve main-action rental-ceiling" data-action="rental-store-ceiling"${off ? `${off} aria-describedby="ceiling-off"` : ""}>Change the ceiling</button>${off ? `<p id="ceiling-off" class="action-reason muted">Changing it needs an allowed tailnet login or the dashboard secret, and a dashboard config file to write.</p>` : ""}</div>`;
}

export function rentalBody(canAct: boolean): string {
  const state = loaded;
  if (!state) return `<p class="muted" role="status">Loading GPU rental…</p>`;
  const off = canAct ? "" : " disabled";
  return `<section class="pf-page set-page rental-page" aria-label="GPU rental">
<div class="set-head"><div><h2>GPU rental</h2><p class="dim">${standing(state)}</p></div>
${toggle(state.enabled, "Renting", "settings-rentals", ` data-enabled="${!state.enabled}"${off}`)}</div>
<div class="set-cards">${spend(state, off)}
<div class="set-panel rental-accounts"><h3 class="set-label">Accounts, asked in this order</h3>
<ul class="set-list">${state.accounts.map((a, i) => accountRow(a, i, state.accounts.length, canAct)).join("")}</ul>
<button type="button" class="dash" data-action="rental-add"${off}>Add an account</button></div></div>
${doorsPanel(doors(state), "The same page for an agent")}</section>`;
}

const act = (path: string, body: unknown, done: string) => send(`${base}/api/settings/rental/${path}`, body, done);

async function send(url: string, body: unknown, done: string) {
  const res = await controlled(url, { body });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) return notify(data.error ?? `Refused: ${res.status}`, "error");
  notify(data.message ?? done);
  await loadRental(true);
  refresh();
}

async function move(id: string, by: number) {
  const order = [...(loaded?.order ?? [])];
  const at = order.indexOf(id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= order.length) return;
  [order[at], order[to]] = [order[to] as string, order[at] as string];
  await act("order", { order }, "Order saved");
  document.querySelector<HTMLElement>(`[data-account="${CSS.escape(id)}"] .row-menu > summary`)?.focus();
}

async function saveKey(account: RentalAccountView) {
  const asked = await choose(
    `<h3>Key of ${esc(account.label)}</h3><p>It goes to the OS keychain, never to a file.</p><label>Key <input type="password" name="key" class="mono" autocomplete="off" required></label>`,
    "Save key",
  );
  const key = (asked?.elements.namedItem("key") as HTMLInputElement | null)?.value.trim();
  if (asked && !key) notify("Paste the key first.", "error");
  if (key) void act(`accounts/${encodeURIComponent(account.id)}/key`, { key }, "Key saved to the keychain");
}

async function setCeiling(account: RentalAccountView) {
  const asked = await choose(
    `<h3>Ceiling of ${esc(account.label)}</h3><p>The most this account may spend, in USD. Leave it empty for only the store ceiling.</p>${CEILING_FIELD(account.ceiling)}`,
    "Save",
  );
  if (asked) sendCeiling(`${base}/api/settings/rental/accounts/${encodeURIComponent(account.id)}/ceiling`, asked);
}

const CEILING_FIELD = (value: number | null) =>
  `<label>USD <input name="ceiling" type="number" min="0.01" step="any" value="${value ?? ""}"></label>`;

function ceilingOf(form: HTMLFormElement): { ceiling: number | null } | undefined {
  const input = form.elements.namedItem("ceiling") as HTMLInputElement | null;
  const value = input?.value.trim() ?? "";
  if (!input || input.validity.badInput || !input.checkValidity()) return undefined;
  if (!value) return { ceiling: null };
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? { ceiling: amount } : undefined;
}

function sendCeiling(url: string, form: HTMLFormElement) {
  const body = ceilingOf(form);
  if (!body) return notify("A ceiling is an amount in USD above 0, or empty for none.", "error");
  void send(url, body, "Ceiling saved");
}

async function setStoreCeiling() {
  const asked = await choose(
    `<h3>Ceiling over every account</h3><p>The most all accounts together may spend, in USD. Nothing is rented while it is empty. An account may have a lower one, from its menu.</p>${CEILING_FIELD(loaded?.ceiling ?? null)}`,
    "Save",
  );
  if (asked) sendCeiling(`${base}/api/settings/rentals`, asked);
}

async function removeAccount(account: RentalAccountView) {
  const sure = await choose(
    `<h3>Remove ${esc(account.label)}?</h3><p>Its own key is cleared from the keychain. An account with an instance not deleted on record, or one that serves the key from before accounts, cannot be removed.</p>`,
    "Remove",
  );
  if (sure) void act(`accounts/${encodeURIComponent(account.id)}/remove`, {}, "Account removed");
}

async function addAccount() {
  const providers = (loaded?.providers ?? [])
    .map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`)
    .join("");
  const form = await choose(
    `<h3>Add an account</h3><p>One key at a provider. Several accounts of the same provider are fine.</p>
<label>Id <input name="id" class="mono" required pattern="[A-Za-z0-9][A-Za-z0-9._+\\-]*" autocomplete="off"></label>
<label>Provider <select name="provider">${providers}</select></label>
<label>Label <input name="label" autocomplete="off"></label>
<label>API URL <input name="baseUrl" class="mono" placeholder="the provider's own" autocomplete="off"></label>`,
    "Add account",
  );
  if (!form) return;
  const value = (name: string) => (form.elements.namedItem(name) as HTMLInputElement | null)?.value.trim() ?? "";
  if (!(form.elements.namedItem("id") as HTMLInputElement).checkValidity())
    return notify(
      "An id starts with a letter or digit, then letters, digits, dots, dashes, plus or underscores.",
      "error",
    );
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
  if (action === "rental-add") {
    void addAccount();
    return true;
  }
  if (action === "rental-store-ceiling") {
    void setStoreCeiling();
    return true;
  }
  const row = target.closest<HTMLElement>("[data-account]");
  const account = loaded?.accounts.find((each) => each.id === row?.dataset.account);
  if (!row || !account) return false;
  const path = `accounts/${encodeURIComponent(account.id)}`;
  if (action === "rental-key") void saveKey(account);
  else if (action === "rental-test") void act(`${path}/test`, {}, "The key works");
  else if (action === "rental-enable") void act(`${path}/enable`, {}, `${account.label} is on`);
  else if (action === "rental-disable") void act(`${path}/disable`, {}, `${account.label} is off`);
  else if (action === "rental-up") void move(account.id, -1);
  else if (action === "rental-down") void move(account.id, 1);
  else if (action === "rental-ceiling") void setCeiling(account);
  else if (action === "rental-remove") void removeAccount(account);
  else return false;
  return true;
}
