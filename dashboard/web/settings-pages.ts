import { doorsOf, doorsPanel } from "./capabilities.ts";
import { choose, controlled } from "./fleet-control.ts";
import { bulkRootFold, projectFolders, type SettingsState } from "./settings.ts";

export type Access = {
  configured: boolean;
  orchestration: boolean;
  terminal_view: boolean;
  terminal_input: boolean;
  templates: string[];
  logins: number;
  secret: boolean;
  audit: string | null;
  actionsPerMinute: number | null;
  agentCap: number;
  canSwitch: boolean;
};

export type AppSettings = SettingsState & { access?: Access };

export type Swatch = { name: string; hex: string };

export type StylePage = {
  project?: string;
  profile?: string;
  colours: Swatch[] | null;
  accents: Swatch[];
  views: { kind: string; shots: string }[];
  editOpen: boolean;
  canPropose: boolean;
  palette: string;
};

type Switch = keyof Pick<Access, "orchestration" | "terminal_view" | "terminal_input">;
type Fact = [string, string, string];

const AGENT_HEADING = "The same page for an agent";
const NEEDS_IDENTITY =
  "Switches need an allowed tailnet login or the dashboard secret, and a dashboard config file to write.";

const SWITCHES: { key: Switch; label: string; allows: string; effect: string }[] = [
  {
    key: "orchestration",
    label: "Fleet actions",
    allows: "message, answer, pause, wake, spawn",
    effect: "Every action is one fleet command and asks you to confirm.",
  },
  {
    key: "terminal_view",
    label: "Terminal view",
    allows: "watch a session",
    effect: "Streams the agent's screen into the Agents page.",
  },
  {
    key: "terminal_input",
    label: "Terminal typing",
    allows: "input, paste, resize",
    effect:
      "Off: only the desktop app may type. On: a caller with the secret or an allowed login types after switching it on in the terminal.",
  },
];

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let refresh: () => void = () => {};

export function initSettingsPages(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  refresh: () => void;
}) {
  base = options.base;
  notify = options.toast;
  refresh = options.refresh;
}

const facts = (items: Fact[]) =>
  `<div class="pf-facts">${items.map(([k, v, note]) => `<div class="pf-fact"><span>${esc(k)}</span><b>${esc(v)}</b><small>${note}</small></div>`).join("")}</div>`;

const table = (heads: string[], rows: string[]) =>
  `<div class="pf-table-wrap"><table class="pf-table"><thead><tr>${heads.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;

const row = (name: string, sub: string, cells: string[], attrs = "") =>
  `<tr class="pf-row"${attrs}><th scope="row"><b>${esc(name)}</b><small class="mono">${esc(sub)}</small></th>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;

const page = (id: string, label: string, writes: string, lead: string, body: string, head = "") =>
  `<section class="pf-page" data-settings-page="${id}" aria-label="${esc(label)}">
<div class="pf-head"><div><p class="pf-writes mono">writes ${esc(writes)}</p><h2>${esc(label)}</h2><p class="pf-lead">${esc(lead)}</p></div>${head}</div>
${body}</section>`;

const configName = (state: SettingsState) => state.configFile ?? "the dashboard config";

export type ProjectsLook = {
  current: string;
  opened: (fold: string) => boolean;
  mark: (id: string, name: string) => string;
  picture: (project: string, path: string) => string;
};

function projectRow(state: AppSettings, root: AppSettings["roots"][number], look: ProjectsLook): string {
  const where = `${root.store}${root.bulk ? ` · bulk ${root.bulk}` : ""}`;
  const count = root.exists ? plural(root.assets, "asset") : "the store is missing";
  return `<li class="project-row" data-project="${esc(root.id)}">
${look.mark(root.id, root.title)}
<div><b>${esc(root.title)}</b><span class="mono dim">${esc(where)}</span><span class="dim">profile ${esc(root.profile ?? "not set")}</span>${root.idHint ? `<small class="pf-warn" role="note">${esc(root.idHint)}</small>` : ""}</div>
<span class="shelf">${root.pictures.map((path) => look.picture(root.id, path)).join("")}</span>
<span class="dim project-count">${count}</span>
<details class="row-fold project-folders" data-keep-open="project:${esc(root.id)}"${look.opened(`project:${root.id}`) ? " open" : ""}><summary class="btn" aria-label="Edit the folders of ${esc(root.title)}">Edit</summary>
<div class="folders">${projectFolders(state, root)}</div></details></li>`;
}

export function projectsBody(state: AppSettings, look: ProjectsLook): string {
  return `<section class="pf-page set-page projects-page" aria-label="Projects and storage">
<div class="set-head"><h2>Projects and storage</h2><a class="btn approve" href="/welcome" data-wizard>New project</a></div>
<ul class="set-list project-list">${state.roots.map((root) => projectRow(state, root, look)).join("")}</ul>
${bulkRootFold(state, look.current, look.opened("bulk-root"))}
${doorsPanel(doorsOf(["projects.list", "projects.show", "projects.create", "storage.show", "storage.roots"]), AGENT_HEADING)}</section>`;
}

const onOff = (key: Switch, on: boolean, label: string, off: string) =>
  `<div class="pf-pills" role="group" aria-label="${esc(label)}">${[true, false]
    .map(
      (value) =>
        `<button type="button" class="pf-pill" data-action="settings-fleet" data-switch="${key}" data-value="${value}" aria-pressed="${value === on}"${off}>${value ? "On" : "Off"}</button>`,
    )
    .join("")}</div>`;

export function accessBody(state: AppSettings, project: string | undefined): string {
  const access = state.access;
  if (!access?.configured)
    return page(
      "agents",
      "Agents and access",
      configName(state),
      "What the Agents page may do through Fleet, who may act, and where agents are stopped.",
      `<p class="muted">Fleet is not set up for this project: add <span class="mono">fleet</span> to the dashboard config.</p>`,
    );
  const off = access.canSwitch ? "" : " disabled";
  const who = [access.logins ? plural(access.logins, "tailnet login") : "", access.secret ? "the dashboard secret" : ""]
    .filter(Boolean)
    .join(" or ");
  const rows = [
    ...SWITCHES.map((s) =>
      row(
        s.label,
        s.allows,
        [esc(s.effect), onOff(s.key, access[s.key], s.label, off), `<span class="mono">fleet.${s.key}</span>`],
        ` data-switch="${s.key}"`,
      ),
    ),
    row("Spawn templates", plural(access.templates.length, "template"), [
      esc(access.templates.join(", ") || "only the built-in templates"),
      "edit in the file",
      `<span class="mono">fleet.templates</span>`,
    ]),
  ];
  return page(
    "agents",
    "Agents and access",
    configName(state),
    "What the Agents page may do through Fleet, who may act, and where agents are stopped.",
    `${facts([
      [
        "Agent cap",
        access.agentCap ? `$${access.agentCap} per asset` : "none",
        "over it, or with no estimate, an agent gets 409",
      ],
      ["Who may act", who || "nobody yet", "the desktop app uses its launch token"],
      [
        "Audit",
        `${access.actionsPerMinute ?? "—"} actions a minute`,
        access.audit
          ? `each written to <span class="mono">${esc(access.audit)}</span>, without its text`
          : "no audit file set",
      ],
    ])}
${access.canSwitch ? "" : `<p class="muted" role="note">${NEEDS_IDENTITY}</p>`}
${table(["Switch", "What it allows", "State", "Config key"], rows)}
${doorsPanel(doorsOf(["agents.access", "agents.list"], { project }), AGENT_HEADING)}`,
    `<p class="pf-saved">The config is backed up before each change.</p>`,
  );
}

const swatches = (items: Swatch[], kind: "colour" | "accent") =>
  `<div class="pal${kind === "accent" ? " pal-glow" : ""}">${items.map((s) => `<i data-swatch="${kind}" title="${esc(s.name)} ${esc(s.hex)}" style="--swatch:${esc(s.hex)}"></i>`).join("")}</div>`;

function stylePalette(style: StylePage): string {
  if (!style.colours)
    return `<div class="set-panel style-palette"><h3 class="set-label">Palette</h3><p class="dim">No palette in the dashboard config.</p></div>`;
  return `<div class="set-panel style-palette"><h3 class="set-label">Palette</h3>${swatches(style.colours, "colour")}
<h3 class="set-label">Glowing accents</h3>${style.accents.length ? swatches(style.accents, "accent") : `<p class="dim">None yet.</p>`}
<details class="fold style-edit" data-fold="styleEditOpen"${style.editOpen ? " open" : ""}><summary class="btn">Edit palette</summary><div id="palette">${style.palette}</div></details></div>`;
}

const styleViews = (style: StylePage) =>
  style.views.length
    ? style.views
        .map((v) => `<div class="style-kind"><b>${esc(v.kind)}</b><div class="shelf">${v.shots}</div></div>`)
        .join("")
    : `<span class="dim">No asset has a picture yet.</span>`;

export function styleBody(style: StylePage): string {
  const propose = style.canPropose
    ? `<button type="button" class="btn approve" data-action="style-propose">Propose a change</button>`
    : "";
  return `<section class="pf-page set-page style-page" aria-label="Style">
<div class="set-head"><h2>Style</h2>${propose}</div>
${stylePalette(style)}
<div class="set-panel style-facts"><div class="answer"><span class="dim">Profile</span><b>${esc(style.profile ?? "not set")}</b></div>
<div class="answer"><span class="dim">Pictures per kind</span><div class="style-views">${styleViews(style)}</div></div></div>
${doorsPanel(doorsOf(["assets.profiles", "review.palette"], { project: style.project }), AGENT_HEADING)}</section>`;
}

async function setSwitch(key: Switch, on: boolean) {
  const label = SWITCHES.find((s) => s.key === key)?.label ?? key;
  const asked = await choose(
    `<h3>Turn ${esc(label.toLowerCase())} ${on ? "on" : "off"}?</h3><p>The dashboard config is backed up, then <span class="mono">fleet.${key}</span> is set to ${on}.</p>`,
    on ? "Turn on" : "Turn off",
  );
  if (!asked) return;
  const res = await controlled(`${base}/api/settings/fleet`, { body: { name: key, on } });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) return notify(data.error ?? `Refused: ${res.status}`, "error");
  notify(`${label} ${on ? "on" : "off"}`);
  refresh();
}

export function handleSettingsPagesAction(action: string | undefined, target: HTMLElement): boolean {
  if (action !== "settings-fleet") return false;
  const data = target.closest<HTMLElement>("[data-switch]")?.dataset;
  if (data?.switch) void setSwitch(data.switch as Switch, data.value === "true");
  return true;
}
