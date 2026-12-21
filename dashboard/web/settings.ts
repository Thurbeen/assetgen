import { choose, controlled } from "./fleet-control.ts";

export type SettingsState = {
  configFile: string | null;
  roots: {
    id: string;
    title: string;
    store: string;
    exists: boolean;
    freeBytes?: number;
    assets: number;
    bulk: string | null;
    bulkExists: boolean;
    bulkFreeBytes?: number;
    idHint?: string;
  }[];
  bulkRoot: string | null;
  canChangeRoots: boolean;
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

const changeButton = (state: SettingsState, field: RootField, project: string, current: string | null) =>
  `<button type="button" class="btn ghost" data-action="settings-root" data-field="${field}" data-project="${esc(project)}" data-current="${esc(current ?? "")}"${state.canChangeRoots ? "" : " disabled"}>Change</button>`;

const folderRow = (label: string, path: string, facts: string, button: string) =>
  `<div class="roots-folder"><dt>${label}</dt><dd><span class="mono roots-path">${esc(path)}</span><span class="muted">${facts}</span>${button}</dd></div>`;

function projectCard(state: SettingsState, r: SettingsState["roots"][number]): string {
  const store = folderRow(
    "Synced store",
    r.store,
    r.exists ? `${free(r.freeBytes)} free · ${r.assets} asset folders` : "missing",
    changeButton(state, "store", r.id, r.store),
  );
  const bulk = folderRow(
    "Bulk folder",
    r.bulk ?? "none: outputs go into the store",
    r.bulk ? (r.bulkExists ? `${free(r.bulkFreeBytes)} free` : "missing") : "",
    changeButton(state, "bulk", r.id, r.bulk),
  );
  const hint = r.idHint ? `<p class="roots-hint">${esc(r.idHint)}</p>` : "";
  return `<article class="roots-project"><h3>${esc(r.title)} <span class="mono muted">${esc(r.id)}</span></h3>${hint}<dl>${store}${bulk}</dl></article>`;
}

function rootsSection(state: SettingsState): string {
  const where = state.canChangeRoots
    ? `Changes are written to <span class="mono">${esc(state.configFile)}</span>, with a backup of the previous version.`
    : state.configFile
      ? `${NEEDS_IDENTITY} The config file is <span class="mono">${esc(state.configFile)}</span>.`
      : "No config file: the store comes from --store or ASSETSMITH_STORE.";
  return `<section class="settings-card" id="storage"><h2>Storage</h2>
  <p class="muted">Where each project keeps its assets. The synced store holds what you review; the bulk folder holds large outputs.</p>
  ${state.roots.map((r) => projectCard(state, r)).join("")}
  <dl class="roots-default">${folderRow("Default bulk root", state.bulkRoot ?? "not set", "", changeButton(state, "bulkRoot", state.roots[0]?.id ?? "", state.bulkRoot))}</dl>
  <p class="muted">${where}</p></section>`;
}

function rentalSection(state: SettingsState): string {
  const { rental } = state;
  const off = rental.canAct ? "" : " disabled";
  return `<section class="settings-card" id="compute"><h2>Compute</h2>
  <p class="muted">Stages run on the local GPU or CPU. Rented GPUs are used only while rentals are on, up to the ceiling.</p>
  <p><button type="button" class="btn ghost" data-action="machine" aria-haspopup="dialog">Show what runs now</button></p>
  <h3>GPU rental</h3>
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

function projectSection(state: SettingsState, title: string): string {
  const projects = state.roots
    .map((r) => `<dt>${esc(r.title)}</dt><dd class="mono">${esc(r.id)}</dd>`)
    .join("");
  return `<section class="settings-card" id="project"><h2>Project</h2>
  <dl class="settings-facts"><dt>Name</dt><dd>${esc(title)}</dd>${projects}</dl>
  <p class="muted">${state.configFile ? `The name and the projects come from <span class="mono">${esc(state.configFile)}</span>.` : "No config file: the store comes from --store or ASSETSMITH_STORE."}</p>
  <p><a class="btn" href="/welcome" data-wizard>Open the setup wizard</a></p></section>`;
}

export const settingsBody = (state: SettingsState, project: { title: string }) =>
  `${rootsSection(state)}${rentalSection(state)}${projectSection(state, project.title)}`;

async function act(path: string, body: unknown, done: string) {
  const res = await controlled(`${base}/api/settings/${path}`, { body });
  const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
  if (!res.ok) return notify(data.error ?? `Refused: ${res.status}`, "error");
  notify(data.message ?? done);
  refresh();
}

type RootField = "store" | "bulk" | "bulkRoot";

type RootCheck = {
  ok: boolean;
  problems: string[];
  freeBytes: number;
  old: { path: string | null; entries: number };
  new: { path: string; exists: boolean; entries: number };
  needsConfirm: boolean;
};

const FIELD_NAME: Record<RootField, string> = {
  store: "synced store",
  bulk: "bulk folder",
  bulkRoot: "default bulk root",
};

const NOTHING_MOVES =
  "Nothing is moved, copied or deleted. A synced store (for example a Nextcloud folder) loses its server copy of a file moved out of it, so move files yourself, with the sync client running.";

const entries = (count: number) => `${count} ${count === 1 ? "entry" : "entries"}`;

function foundWhere(field: RootField, check: RootCheck): string {
  const old = check.old.path
    ? `<li>Old folder <span class="mono">${esc(check.old.path)}</span>: ${entries(check.old.entries)}, they stay there.</li>`
    : "";
  const created = check.new.exists ? entries(check.new.entries) : "does not exist yet, it will be created";
  return `<ul class="roots-found">${old}<li>New folder <span class="mono">${esc(check.new.path)}</span>: ${created}.</li></ul>
  <p>Free space: ${free(check.freeBytes)}</p>
  ${check.needsConfirm ? `<label class="roots-confirm"><input type="checkbox" name="confirmEmpty"> I will move the files myself: the new ${FIELD_NAME[field]} is empty while the old one holds files.</label>` : ""}`;
}

async function changeRoot(field: RootField, project: string, current: string) {
  const asked = await choose(
    `<h3>Change the ${FIELD_NAME[field]}</h3><p>${NOTHING_MOVES}</p><label>Folder <input name="path" class="mono" autocomplete="off" required value="${esc(current)}"></label>`,
    "Check",
  );
  const path = (asked?.elements.namedItem("path") as HTMLInputElement | null)?.value.trim();
  if (!path) return;
  const url = `/p/${encodeURIComponent(project)}/api/settings/roots`;
  const res = await controlled(url, { body: { [field]: path, check: true } });
  const check = (await res.json().catch(() => ({}))) as RootCheck & { error?: string };
  if (!res.ok) return notify(check.error ?? `Refused: ${res.status}`, "error");
  if (!check.ok) return notify(check.problems.join("; "), "error");
  const saved = await choose(
    `<h3>Save the ${FIELD_NAME[field]}?</h3><p>${NOTHING_MOVES}</p>${foundWhere(field, check)}`,
    "Save",
  );
  if (!saved) return;
  const confirmEmpty = (saved.elements.namedItem("confirmEmpty") as HTMLInputElement | null)?.checked === true;
  if (check.needsConfirm && !confirmEmpty) return notify("Tick the confirmation to save an empty folder.", "error");
  const done = await controlled(url, { body: { [field]: path, confirmEmpty } });
  const answer = (await done.json().catch(() => ({}))) as { error?: string };
  if (!done.ok) return notify(answer.error ?? `Refused: ${done.status}`, "error");
  notify(`The ${FIELD_NAME[field]} is now ${path}`);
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
  const data = target.closest<HTMLElement>("[data-field]")?.dataset;
  if (action === "settings-root" && data)
    void changeRoot(data.field as RootField, data.project ?? "", data.current ?? "");
  else if (action === "settings-save-key") void saveKey();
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
