import { doorsOf, doorsPanel } from "./capabilities.ts";
import { keepsSecret } from "./ask.ts";
import { usd } from "./estimate.ts";
import { bulkRootFold, projectFolders, type SettingsState } from "./settings.ts";

export type Access = {
  logins: number;
  secret: boolean;
  audit: string | null;
  actionsPerMinute: number | null;
  agentCap: number;
};

export type AppSettings = SettingsState & { access?: Access };

export type Swatch = { name: string; hex: string };

export type StylePage = {
  project?: string;
  profile?: string;
  direction: string;
  colours: Swatch[] | null;
  accents: Swatch[];
  views: { kind: string; shots: string }[];
  editOpen: boolean;
  canPropose: boolean;
  palette: string;
};

const AGENT_HEADING = "The same page for an agent";
const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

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
<div><b>${esc(root.title)}</b><span class="mono dim">${esc(where)}</span>${root.idHint ? `<small class="pf-warn" role="note">${esc(root.idHint)}</small>` : ""}</div>
<span class="shelf">${root.pictures.map((path) => look.picture(root.id, path)).join("")}</span>
<span class="dim project-count">${count}</span>
<details class="row-fold project-folders" data-keep-open="project:${esc(root.id)}"${look.opened(`project:${root.id}`) ? " open" : ""}><summary class="btn" aria-label="Edit the folders of ${esc(root.title)}">Edit</summary>
<p class="dim project-profile">profile ${esc(root.profile ?? "not set")}</p><div class="folders">${projectFolders(state, root)}</div></details></li>`;
}

export function projectsBody(state: AppSettings, look: ProjectsLook): string {
  return `<section class="pf-page set-page projects-page" aria-label="Projects and storage">
<div class="set-head"><h2>Projects and storage</h2><a class="btn approve" href="/welcome" data-wizard>New project</a></div>
<ul class="set-list project-list">${state.roots.map((root) => projectRow(state, root, look)).join("")}</ul>
${bulkRootFold(state, look.current, look.opened("bulk-root"))}
${doorsPanel(doorsOf(["projects.list", "projects.show", "projects.create", "storage.show", "storage.roots"]), AGENT_HEADING)}</section>`;
}

type Fact = [string, string, string];

export function accessBody(state: AppSettings, project: string | undefined, rentalHref: string): string {
  const { access, rental } = state;
  const who = [
    access?.logins ? plural(access.logins, "tailnet login") : "",
    access?.secret ? "the dashboard secret" : "",
  ].filter(Boolean);
  const facts: Fact[] = [
    [
      "Who may act",
      who.join(" or ") || "the desktop app only",
      rental.canAct
        ? `the desktop app uses its launch token; others need <span class="mono">fleet.access</span> in ${esc(configName(state))}`
        : `no setting can be changed on the page until <span class="mono">fleet.access</span> is set in ${esc(configName(state))}`,
    ],
    [
      "Renting",
      rental.enabled ? "on" : "off",
      rental.ceiling === null
        ? "no store ceiling is set"
        : `the store ceiling is ${usd(rental.ceiling)}, for agents and people`,
    ],
    [
      "Agent cap",
      `${usd(access?.agentCap ?? 0)} per machine`,
      `an agent rents no machine over it without a budget; you change it with <span class="mono">thurcast rental agent-cap USD</span>`,
    ],
    [
      "Audit",
      access?.actionsPerMinute ? `${access.actionsPerMinute} actions a minute` : "—",
      access?.audit
        ? `each written to <span class="mono">${esc(access.audit)}</span>, without its text`
        : "no audit file set",
    ],
  ];
  return `<section class="pf-page set-page access-page" data-settings-page="access" aria-label="Access and limits">
<div class="set-head"><h2>Access and limits</h2><a class="btn approve" data-nav href="${esc(rentalHref)}">Change rental limits</a></div>
<div class="set-panel"><dl class="access-facts">${facts.map(([k, v, note]) => `<div><dt>${esc(k)}</dt><dd><b>${esc(v)}</b> <span class="dim">${note}</span></dd></div>`).join("")}</dl>${keepsSecret() ? `<button class="btn ghost" type="button" data-action="secret-forget">Forget the secret</button>` : ""}</div>
${doorsPanel(doorsOf(["agents.access", "rental.switch", "rental.grant"], { project }), AGENT_HEADING)}</section>`;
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
    : `<button type="button" class="btn approve main-action" disabled aria-describedby="propose-off">Propose a change</button><p id="propose-off" class="action-reason muted">Set <span class="mono">palette.proposals</span> in the dashboard config to propose one.</p>`;
  return `<section class="pf-page set-page style-page" aria-label="Style">
<div class="set-head"><h2>Style</h2>${propose}</div>
${stylePalette(style)}
<div class="set-panel style-facts">${style.direction}<div class="answer"><span class="dim">Profile</span><b>${esc(style.profile ?? "not set")}</b></div>
<div class="answer"><span class="dim">Pictures per kind</span><div class="style-views">${styleViews(style)}</div></div></div>
${doorsPanel(doorsOf(["assets.profiles", "review.palette"], { project: style.project }), AGENT_HEADING)}</section>`;
}
