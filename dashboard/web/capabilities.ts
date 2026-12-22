import { ICONS, type IconKey } from "./icons.ts";

export type Capability = {
  id: string;
  area: string;
  does: string;
  pages: string[];
  file: string | null;
  commands: string[];
  core: string[];
  routes: string[];
  limit?: string;
};
export type Note = { title: string; text: string };
export type CapabilityTable = {
  cli: string;
  coreCli: string;
  areas: string[];
  capabilities: Capability[];
  notes: Note[];
  bodies: Record<string, string>;
};
export type Door = "file" | "cli" | "api";
export type Doors = Record<Door, string>;
export type Fill = Record<string, string | number | undefined>;

const DOORS: [Door, string][] = [
  ["file", "File"],
  ["cli", "CLI"],
  ["api", "API"],
];
const ALL = "all";

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ic = (key: IconKey) => `<svg class="ic sm" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let rerender: () => void = () => {};
let pageLink: (page: string) => { href: string; label: string } = (page) => ({ href: page, label: page });
let table: CapabilityTable | undefined;
let loading: Promise<CapabilityTable> | undefined;
let door: Door = "cli";
let area = ALL;
let query = "";
let shownDoor = "";

export function initCapabilities(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  render: () => void;
  pageLink: (page: string) => { href: string; label: string };
}) {
  ({ base, render: rerender, pageLink } = options);
  notify = options.toast;
  document.addEventListener("input", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.id !== "capability-search") return;
    query = input.value;
    showMatches();
  });
}

export function loadCapabilities(): Promise<CapabilityTable> {
  loading ??= fetch(`${base}/api/capabilities`)
    .then((res) => {
      if (!res.ok) throw new Error(`/api/capabilities: ${res.status}`);
      return res.json() as Promise<CapabilityTable>;
    })
    .then((loaded) => (table = loaded))
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

const fillIn = (text: string, fill: Fill) =>
  text.replace(/\b[A-Z][A-Z_]+\b/g, (word) => (fill[word] === undefined ? word : String(fill[word])));

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const routeLine = (route: string, fill: Fill) => {
  const [method = "", path = ""] = fillIn(route, fill).split(" ");
  return `${method.padEnd(4)} ${base}${path}`;
};

const commandsOf = (entry: Capability, found: CapabilityTable) =>
  entry.commands.length
    ? entry.commands.map((command) => `${found.cli} ${command}`)
    : entry.core.map((command) => `${found.coreCli} ${command}`);

export function doorsOf(ids: string[], options: { project?: string; fill?: Fill; file?: string } = {}): Doors {
  const entries = (table?.capabilities ?? []).filter((entry) => ids.includes(entry.id));
  if (!table) return { file: "Loading…", cli: "Loading…", api: "Loading…" };
  const found = table;
  const fill = options.fill ?? {};
  const flag = options.project ? ` --project ${quoted(options.project)}` : "";
  const files = [...new Set(entries.flatMap((entry) => (entry.file ? [fillIn(entry.file, fill)] : [])))];
  const width = (lines: string[]) => Math.max(0, ...lines.map((line) => line.length)) + 3;
  const annotated = (pairs: [string, string, string?][]) => {
    const pad = width(pairs.map(([line]) => line));
    return pairs
      .map(([line, note, body]) => `${line.padEnd(pad)}# ${note}${body ? `\n     ${fillIn(body, fill)}` : ""}`)
      .join("\n");
  };
  const limits = [...new Set(entries.flatMap((entry) => (entry.limit ? [entry.limit] : [])))];
  return {
    file:
      [...files.map((file) => `# ${file}`), ...(options.file ? [options.file] : [])].join("\n") ||
      "# no file: use the CLI or the API",
    cli:
      annotated(
        entries.flatMap((entry) =>
          commandsOf(entry, found).map((command): [string, string] => [
            `${fillIn(command, fill)}${command.startsWith(found.cli) ? flag : ""}`,
            entry.does.toLowerCase(),
          ]),
        ),
      ) || "# no command: use the API",
    api:
      [
        annotated(
          entries.flatMap((entry) =>
            entry.routes.map((route): [string, string, string?] => [
              routeLine(route, fill),
              entry.does.toLowerCase(),
              found.bodies[route],
            ]),
          ),
        ),
        ...limits.map((limit) => `# ${limit}`),
      ]
        .filter(Boolean)
        .join("\n") || "# no route: use the CLI",
  };
}

export function doorsPanel(doors: Doors, heading: string): string {
  shownDoor = doors[door];
  const tabs = DOORS.map(
    ([id, label]) =>
      `<button type="button" class="pf-door" data-action="capability-door" data-door="${id}" aria-pressed="${door === id}">${label}</button>`,
  ).join("");
  return `<section class="pf-doors" aria-label="${esc(heading)}"><div class="pf-doors-bar"><h3>${esc(heading)}</h3>${tabs}<button type="button" class="pf-door pf-copy" data-action="capability-copy">${ic("copy")} Copy</button></div><pre class="mono">${esc(shownDoor)}</pre></section>`;
}

const searchText = (entry: Capability) =>
  [
    entry.id,
    entry.area,
    entry.does,
    entry.limit,
    entry.file,
    ...entry.pages,
    ...entry.commands,
    ...entry.core,
    ...entry.routes,
  ]
    .join(" ")
    .toLowerCase();

const matches = (entry: Capability) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = searchText(entry);
  return words.every((word) => text.includes(word));
};

const visible = (entry: Capability) => matches(entry) && (area === ALL || entry.area === area);

export const capabilityCount = () =>
  table ? `${table.capabilities.filter(visible).length} of ${table.capabilities.length} capabilities` : "loading";

function showMatches() {
  let shown = 0;
  for (const row of document.querySelectorAll<HTMLElement>(".cap-row")) {
    const entry = table?.capabilities.find((capability) => capability.id === row.dataset.capability);
    row.hidden = !entry || !visible(entry);
    if (!row.hidden) shown++;
  }
  for (const group of document.querySelectorAll<HTMLElement>(".cap-group"))
    group.hidden = !group.querySelector(".cap-row:not([hidden])");
  const crumb = document.querySelector(".place-crumb");
  if (crumb) crumb.textContent = (crumb.textContent ?? "").replace(/·[^·]*$/, `· ${capabilityCount()}`);
  const none = document.querySelector<HTMLElement>(".cap-none");
  if (none) none.hidden = shown > 0;
}

const copyButton = (text: string, label: string) =>
  `<button type="button" class="cap-copy" data-action="capability-copy" data-copy="${esc(text)}" aria-label="Copy ${esc(label)}" title="Copy">${ic("copy")}</button>`;

type Line = { copy: string; shown: string };

const cell = (lines: Line[], label: string) =>
  lines.length
    ? lines
        .map(
          ({ copy, shown }) =>
            `<div class="cap-line">${copyButton(copy, `${label}: ${copy}`)}<code class="mono">${esc(shown)}</code></div>`,
        )
        .join("")
    : `<span class="cap-none-cell">none</span>`;

const shortCommand = (command: string, found: CapabilityTable): Line => ({
  copy: command,
  shown: command.startsWith(`${found.cli} `) ? command.slice(found.cli.length + 1) : command,
});

const shortRoute = (route: string): Line => {
  const [method = "", path = ""] = route.split(" ");
  return { copy: `${method} ${base}${path}`, shown: `${method} ${path.replace(/^\/api\//, "")}` };
};

function row(entry: Capability, found: CapabilityTable): string {
  const page = entry.pages[0];
  const link = page ? pageLink(page) : undefined;
  return `<tr class="cap-row" data-capability="${esc(entry.id)}">
    <th scope="row"><div class="cap-does">${esc(entry.does)}</div>${entry.limit ? `<div class="cap-limit">${esc(entry.limit)}</div>` : ""}</th>
    <td>${link ? `<a data-nav href="${esc(link.href)}">${esc(link.label)}</a>` : `<span class="cap-none-cell">command line only</span>`}</td>
    <td class="cap-file">${cell(entry.file ? [{ copy: entry.file, shown: entry.file }] : [], "file")}</td>
    <td class="cap-cli">${cell(
      commandsOf(entry, found).map((command) => shortCommand(command, found)),
      "command",
    )}</td>
    <td class="cap-api">${cell(entry.routes.map(shortRoute), "route")}</td>
  </tr>`;
}

export function capabilitiesBody(): string {
  if (!table) return `<div class="empty"><p>Loading the capabilities…</p></div>`;
  const found = table;
  const counts = (name: string) =>
    name === ALL ? found.capabilities.length : found.capabilities.filter((entry) => entry.area === name).length;
  const chips = [ALL, ...found.areas]
    .map(
      (name) =>
        `<button type="button" class="cap-area-chip" data-action="capability-area" data-area="${esc(name)}" aria-pressed="${area === name}">${esc(capitalised(name))} <span class="note">${counts(name)}</span></button>`,
    )
    .join("");
  const groups = found.areas
    .map(
      (name) =>
        `<tbody class="cap-group" data-area="${esc(name)}"><tr class="cap-group-head"><th colspan="5" scope="rowgroup">${esc(capitalised(name))}</th></tr>${found.capabilities
          .filter((entry) => entry.area === name)
          .map((entry) => row(entry, found))
          .join("")}</tbody>`,
    )
    .join("");
  const notes = found.notes
    .map((note) => `<div class="cap-note"><h2>${esc(note.title)}</h2><p>${esc(note.text)}</p></div>`)
    .join("");
  return `<p class="cap-ask">The same list answers <code class="mono">${esc(found.cli)} capabilities --json</code> and <code class="mono">GET ${esc(base)}/api/capabilities</code>.</p>
    <div class="cap-tools"><label class="search">${ic("search")}<input type="search" id="capability-search" aria-label="Search capabilities" placeholder="Search: a word, a file, a command or a route" enterkeyhint="search" value="${esc(query)}"></label>
    <div class="cap-areas" role="group" aria-label="Areas">${chips}</div></div>
    <div class="cap-table-wrap"><table class="cap-table">
      <thead><tr><th scope="col">Capability</th><th scope="col">In the app</th><th scope="col">File</th><th scope="col">CLI: ${esc(found.cli)} …</th><th scope="col">API: ${esc(base)}/api/…</th></tr></thead>
      ${groups}
    </table><p class="cap-none" hidden>No capability matches. Clear the search or pick All.</p></div>
    <div class="cap-notes">${notes}</div>`;
}

export function afterCapabilitiesRender() {
  if (document.querySelector(".cap-table")) showMatches();
}

export function handleCapabilityAction(action: string | undefined, target: HTMLElement): boolean {
  switch (action) {
    case "capability-door": {
      const picked = target.closest<HTMLElement>("[data-door]")?.dataset.door;
      if (picked === "file" || picked === "cli" || picked === "api") door = picked;
      rerender();
      return true;
    }
    case "capability-area":
      area = target.closest<HTMLElement>("[data-area]")?.dataset.area ?? ALL;
      for (const chip of document.querySelectorAll<HTMLElement>(".cap-area-chip"))
        chip.setAttribute("aria-pressed", String(chip.dataset.area === area));
      showMatches();
      return true;
    case "capability-copy": {
      const text = target.closest<HTMLElement>("[data-copy]")?.dataset.copy ?? shownDoor;
      void navigator.clipboard?.writeText(text).then(
        () => notify("Copied: paste it in a terminal or a request"),
        () => notify("The clipboard refused the copy", "bad"),
      );
      return true;
    }
  }
  return false;
}
