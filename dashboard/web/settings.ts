import { choose, controlled } from "./fleet-control.ts";

export type SettingsState = {
  configFile: string | null;
  roots: {
    id: string;
    title: string;
    profile?: string | null;
    store: string;
    exists: boolean;
    freeBytes?: number;
    assets: number;
    bulk: string | null;
    bulkExists: boolean;
    bulkFreeBytes?: number;
    pictures: string[];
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

const GIGABYTE = 1024 ** 3;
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
  `<button type="button" class="btn ghost" data-action="settings-root" data-field="${field}" data-project="${esc(project)}" data-current="${esc(current ?? "")}" aria-label="Change the ${FIELD_NAME[field]}"${state.canChangeRoots ? "" : " disabled"}>Change</button>`;

type Root = SettingsState["roots"][number];

const changeNote = (state: SettingsState) =>
  state.canChangeRoots
    ? `Changing a folder moves no file. It is written to <span class="mono">${esc(state.configFile ?? "")}</span>, with a backup.`
    : state.configFile
      ? `Changing a folder moves no file. ${esc(NEEDS_IDENTITY)}`
      : "No config file: the store comes from --store or THURCAST_STORE.";

const folderLine = (name: string, path: string, note: string, button: string) =>
  `<div class="folder"><span class="dim">${name}</span><div><span class="roots-path mono">${esc(path)}</span><small>${note}</small></div>${button}</div>`;

export function projectFolders(state: SettingsState, root: Root): string {
  const store = folderLine(
    "Store",
    root.store,
    `synced: reviewed and kept files${root.exists ? ` · ${free(root.freeBytes)} free` : " · missing"}`,
    changeButton(state, "store", root.id, root.store),
  );
  const bulk = folderLine(
    "Bulk",
    root.bulk ?? "none",
    root.bulk
      ? `not synced: large tries and intermediates${root.bulkExists ? ` · ${free(root.bulkFreeBytes)} free` : " · missing"}`
      : "none set: outputs go into the store",
    changeButton(state, "bulk", root.id, root.bulk),
  );
  const warn = root.idHint ? `<small class="pf-warn" role="note">${esc(root.idHint)}</small>` : "";
  return `${store}${bulk}${warn}<p class="dim">${changeNote(state)}</p>`;
}

export const bulkRootFold = (state: SettingsState, project: string, open: boolean) =>
  `<details class="fold bulk-root" data-keep-open="bulk-root"${open ? " open" : ""}><summary>Default bulk root: <span class="mono">${esc(state.bulkRoot ?? "none")}</span></summary>
${folderLine("Default root", state.bulkRoot ?? "none", "a new project's bulk folder goes under it", changeButton(state, "bulkRoot", project, state.bulkRoot))}</details>`;

type Fact = { k: string; v: string; note: string; warn?: string };

const factsPanel = (facts: Fact[]) =>
  `<div class="pf-facts">${facts.map((f) => `<div class="pf-fact"><span>${f.k}</span><b>${f.v}</b><small>${f.note}</small>${f.warn ? `<small class="pf-warn" role="note">${esc(f.warn)}</small>` : ""}</div>`).join("")}</div>`;

export const storageErrorPanel = (message: string) =>
  factsPanel([{ k: "Folders", v: "could not be read", note: "Reload the page to try again.", warn: message }]);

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
  else if (action === "settings-rentals")
    void setRentals(
      target.closest<HTMLElement>("[data-enabled]")?.dataset.enabled === "true",
      state?.rental.ceiling ?? null,
    );
  else return false;
  return true;
}
