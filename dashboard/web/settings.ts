import { choose, controlled } from "./fleet-control.ts";

export type SettingsState = {
  configFile: string | null;
  roots: { id: string; title: string; store: string; exists: boolean; freeBytes?: number; assets: number }[];
  rental: {
    provider: string;
    keychain: "stored" | "absent" | "unavailable" | "unknown";
    enabled: boolean;
    ceiling: number | null;
    canAct: boolean;
  };
};

const KEY_INPUT = "rental-key-input";
const GIGABYTE = 1024 ** 3;
const KEYCHAIN_TEXT = {
  stored: "stored in the OS keychain (libsecret)",
  absent: "not stored",
  unavailable: "the OS keychain is unavailable: secret-tool (libsecret, Linux) is not installed",
  unknown: "unknown: the keychain did not answer",
};
const NEEDS_IDENTITY =
  "Actions need an allowed tailnet login or the dashboard secret: set fleet.access in the dashboard config.";

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let refresh: () => void = () => {};

export function initSettings(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  refresh: () => void;
}) {
  base = options.base;
  notify = options.toast;
  refresh = options.refresh;
}

const free = (bytes: number | undefined) => (bytes === undefined ? "—" : `${(bytes / GIGABYTE).toFixed(1)} GB`);

function rootsSection(state: SettingsState): string {
  return `<section class="settings-section"><h2>Storage roots</h2>
  <table class="settings-table"><thead><tr><th>Project</th><th>Id</th><th>Store</th><th>Exists</th><th>Free</th><th>Assets</th></tr></thead><tbody>${state.roots
    .map(
      (r) =>
        `<tr><td>${esc(r.title)}</td><td class="mono">${esc(r.id)}</td><td class="mono">${esc(r.store)}</td><td>${r.exists ? "yes" : "no"}</td><td>${free(r.freeBytes)}</td><td>${r.assets}</td></tr>`,
    )
    .join("")}</tbody></table>
  <p class="muted">Edit the store paths in this file: <span class="mono">${esc(state.configFile ?? "no config file: the store comes from --store or ASSETSMITH_STORE")}</span></p>
  <p><a class="btn" href="/welcome" data-wizard>Open the setup wizard</a></p></section>`;
}

function rentalSection(state: SettingsState): string {
  const { rental } = state;
  const off = rental.canAct ? "" : " disabled";
  return `<section class="settings-section"><h2>GPU rental</h2>
  <dl class="settings-facts">
    <dt>Provider</dt><dd>${esc(rental.provider)}</dd>
    <dt>Key</dt><dd>${KEYCHAIN_TEXT[rental.keychain]}</dd>
    <dt>Rentals</dt><dd>${rental.enabled ? "on" : "off"}</dd>
    <dt>Ceiling</dt><dd>${rental.ceiling === null ? "not set" : `$${esc(rental.ceiling)}`}</dd>
  </dl>
  ${rental.canAct ? "" : `<p class="muted">${NEEDS_IDENTITY}</p>`}
  <div class="settings-key">
    <label>Key <input type="password" id="${KEY_INPUT}" autocomplete="off"${off}></label>
    <button type="button" class="btn" data-action="settings-save-key"${off}>Save key</button>
    <button type="button" class="btn ghost" data-action="settings-remove-key"${rental.canAct && rental.keychain === "stored" ? "" : " disabled"}>Remove key</button>
    <button type="button" class="btn ghost" data-action="settings-test-key"${off}>Test</button>
  </div>
  <p class="muted">One key serves every project.</p>
  <p><button type="button" class="btn ${rental.enabled ? "ghost" : "approve"}" data-action="settings-rentals" data-enabled="${!rental.enabled}"${off}>${rental.enabled ? "Turn rentals off" : "Turn rentals on"}</button></p></section>`;
}

export const settingsBody = (state: SettingsState) => `${rootsSection(state)}${rentalSection(state)}`;

async function act(path: string, body: unknown, done: string) {
  const res = await controlled(`${base}/api/settings/${path}`, { body });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) return notify(data.error ?? `Refused: ${res.status}`, "error");
  notify(data.message ?? done);
  refresh();
}

async function saveKey() {
  const input = document.getElementById(KEY_INPUT) as HTMLInputElement | null;
  const key = input?.value ?? "";
  if (!input || !key.trim()) return notify("Enter the key first.", "error");
  await act("rental-key", { key }, "Key saved to the keychain");
  input.value = "";
}

async function setRentals(enabled: boolean, ceiling: number | null) {
  if (enabled) {
    const confirmed = await choose(
      `<h3>Turn rentals on?</h3><p>Paid GPU instances may be created. The ceiling is <b>${ceiling === null ? "not set: nothing is rented until one is" : `$${esc(ceiling)}`}</b>.</p>`,
      "Turn on",
    );
    if (!confirmed) return;
  }
  await act("rentals", { enabled }, enabled ? "Rentals are on" : "Rentals are off");
}

export function handleSettingsAction(
  action: string | undefined,
  target: HTMLElement,
  state: SettingsState | undefined,
): boolean {
  if (action === "settings-save-key") void saveKey();
  else if (action === "settings-remove-key") void act("rental-key/remove", {}, "Key removed");
  else if (action === "settings-test-key") void act("rental-test", {}, "Key works");
  else if (action === "settings-rentals")
    void setRentals(
      target.closest<HTMLElement>("[data-enabled]")?.dataset.enabled === "true",
      state?.rental.ceiling ?? null,
    );
  else return false;
  return true;
}
