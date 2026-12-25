import { ICONS, type IconKey } from "./icons.ts";

type Capability = {
  id: string;
  does: string;
  file: string | null;
  commands: string[];
  core: string[];
  routes: string[];
  limit?: string;
};
export type CapabilityTable = {
  cli: string;
  coreCli: string;
  capabilities: Capability[];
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

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ic = (key: IconKey) => `<svg class="ic sm" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let rerender: () => void = () => {};
let table: CapabilityTable | undefined;
let loading: Promise<CapabilityTable> | undefined;
let door: Door = "cli";
let shownDoor = "";
let doorsOpen = false;

export const closeDoors = () => {
  doorsOpen = false;
};

export function initCapabilities(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  render: () => void;
}) {
  ({ base, render: rerender } = options);
  notify = options.toast;
  document.addEventListener("click", ({ target }) => {
    const fold = target instanceof Element && target.closest(".agents-fold > summary")?.parentElement;
    if (fold instanceof HTMLDetailsElement) doorsOpen = !fold.open;
  });
  document.addEventListener(
    "toggle",
    (event) => {
      const fold = event.target;
      if (!(fold instanceof HTMLDetailsElement)) return;
      if (fold.matches(".agents-fold")) doorsOpen = fold.open;
    },
    true,
  );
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
  return `<details class="fold agents-fold"${doorsOpen ? " open" : ""}><summary>For agents: file, command, route</summary><section class="pf-doors" aria-label="${esc(heading)}"><div class="pf-doors-bar">${tabs}<button type="button" class="pf-door pf-copy" data-action="capability-copy">${ic("copy")} Copy</button></div><pre class="mono">${esc(shownDoor)}</pre></section></details>`;
}

export function handleCapabilityAction(action: string | undefined, target: HTMLElement): boolean {
  switch (action) {
    case "capability-door": {
      const picked = target.closest<HTMLElement>("[data-door]")?.dataset.door;
      if (picked === "file" || picked === "cli" || picked === "api") door = picked;
      rerender();
      return true;
    }
    case "capability-copy": {
      void navigator.clipboard?.writeText(shownDoor).then(
        () => notify("Copied: paste it in the chat or a terminal"),
        () => notify("The clipboard refused the copy", "bad"),
      );
      return true;
    }
  }
  return false;
}
