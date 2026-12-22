import { doorsOf, doorsPanel } from "./capabilities.ts";
import { choose, controlled } from "./fleet-control.ts";
import type { SettingsState } from "./settings.ts";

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

export type StylePage = {
  project?: string;
  profile?: string;
  kinds: string[];
  accents: number | null;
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

export function projectsBody(state: AppSettings, folders: string): string {
  const rows = state.roots.map((root) =>
    row(root.title, root.id, [
      `<span class="mono">${esc(root.store)}</span>`,
      root.profile ? `<span class="mono">${esc(root.profile)}</span>` : "not set",
      root.exists ? plural(root.assets, "asset") : "the store is missing",
    ]),
  );
  const create = `<p><a class="btn" href="/welcome" data-wizard>New project</a></p>`;
  return page(
    "projects",
    "Projects and storage",
    configName(state),
    "Every project is one asset store with an optional bulk folder. The project switcher in the menu lists these.",
    `${folders}
${facts([
      ["Projects", String(state.roots.length), "each has its own pipeline and folders"],
      ["New project", "setup wizard", "refused when folders overlap or are not empty"],
      [
        "Config",
        state.configFile ? "dashboard config" : "none",
        state.configFile ? `<span class="mono">${esc(state.configFile)}</span>` : "the store comes from --store",
      ],
    ])}
${table(["Project", "Store", "Profile", "Assets"], rows)}
${doorsPanel(doorsOf(["projects.list", "projects.show", "projects.create", "storage.show", "storage.roots"]), AGENT_HEADING)}`,
    create,
  );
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

export function styleHead(style: StylePage): string {
  const rows = [
    row("Views", "per kind", [esc(style.kinds.join(", ") || "none"), "the views stage", "edit in the file"]),
    row("Palette", style.accents === null ? "not set" : plural(style.accents, "accent"), [
      style.accents === null ? "no palette in the dashboard config" : "assigned per asset by the generator",
      "the generator",
      style.accents === null ? "edit in the file" : "propose one below",
    ]),
  ];
  return page(
    "style",
    "Style",
    "the project config in the private profile folder",
    "What the project's assets look like: its profile, the views drawn of each asset, and its palette.",
    `${facts([
      ["Profile", style.profile ?? "not set", "kept in the private profile folder, never in the repository"],
      [
        "Palette",
        style.accents === null ? "none" : plural(style.accents, "accent"),
        "a change is proposed here; the generator accepts or rejects it",
      ],
      ["Kinds", style.kinds.join(", ") || "none", "each with its own views and pose"],
    ])}
${table(["Setting", "Value", "Read by", "Change"], rows)}
${doorsPanel(doorsOf(["assets.profiles", "review.palette"], { project: style.project }), AGENT_HEADING)}
<div id="palette">${style.palette}</div>`,
  );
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
