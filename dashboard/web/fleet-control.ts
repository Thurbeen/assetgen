export type FleetControl = {
  orchestration: boolean;
  terminal: boolean;
  typing: "app" | "config" | false;
  identity: string;
};
type Limits = {
  name: string;
  harness: string;
  model: string;
  host: string;
  pauseAfterMs: number | null;
  configRef: string;
};
type Template = {
  name: string;
  builtIn: boolean;
  label: string;
  note: string;
  context: string[];
  needs?: string;
  budget: string;
  variables: string[];
  tasks: Limits[];
};
type SpawnContext = { project: string; agentCap: string; stages: { id: string; label: string }[] };
type Started = { id: string; budget: string; tasks: Limits[] };
type XTerm = {
  cols: number;
  rows: number;
  options: Record<string, unknown>;
  open(el: HTMLElement): void;
  write(data: string | Uint8Array, parsed?: () => void): void;
  reset(): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  blur(): void;
  dispose(): void;
  modes: { applicationCursorKeysMode: boolean };
  parser: {
    registerCsiHandler(id: { prefix?: string; intermediates?: string; final: string }, handler: () => boolean): void;
    registerDcsHandler(id: { intermediates?: string; final: string }, handler: () => boolean): void;
    registerOscHandler(code: number, handler: (data: string) => boolean): void;
  };
  loadAddon(addon: unknown): void;
  onData(listener: (data: string) => void): void;
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
  hasSelection(): boolean;
  buffer: {
    active: { length: number; getLine(index: number): { translateToString(trim: boolean): string } | undefined };
  };
};
type Size = { cols: number; rows: number };
type Fitter = { proposeDimensions(): Size | undefined };
type InputState = "connecting" | "live" | "read-only" | "locked" | "disconnected";
type Typed = { input: string } | { paste: string };
type StreamEnd = { why: string; again: boolean; locked?: boolean; opened?: boolean };
type WatchedTask = { name: string; agentState: string };

const SECRET_KEY = "thurcast-fleet-secret";
const LEGACY_SECRET_KEY = "assetsmith-fleet-secret";
const RESIZE_DEBOUNCE_MS = 150;
const RETRY_FIRST_MS = 200;
const RETRY_LAST_MS = 3000;
const POST_TIMEOUT_MS = 5000;
const MAX_BUFFER_CHARS = 64 * 1024;
const RETRYABLE = new Set([429, 503]);
const RECONNECT_FIRST_MS = 500;
const RECONNECT_LAST_MS = 10_000;
const SILENCE_MS = 45_000;
const FONT_FAMILY = '"JetBrains Mono", ui-monospace, Menlo, monospace';
const FONT_PX = 13;
const TOUCH_FONT_PX = 12;
const SMALLEST_FONT_PX = 9;
const LARGEST_FONT_PX = 20;
const SMALLEST_SIDE = 10;
const MOUSE_REPORT = "\x1b[<";
const HOVER_REPORT = `${MOUSE_REPORT}35;`;
const FOCUS_GAINED = "\x1b[I";
const FOCUS_LOST = "\x1b[O";
const ARROW_PREFIX = "\x1b[";
const APPLICATION_ARROW_PREFIX = "\x1bO";
const ARROWS = new Set(["Left", "Up", "Down", "Right"]);
const touchFirst = matchMedia("(pointer: coarse)");
const PHONE_KEYS: [label: string, face: string, bytes: string][] = [
  ["Esc", "Esc", "\x1b"],
  ["Tab", "Tab", "\t"],
  ["Shift+Tab", "⇧Tab", "\x1b[Z"],
  ["Ctrl+C", "^C", "\x03"],
  ["Left", "←", "\x1b[D"],
  ["Up", "↑", "\x1b[A"],
  ["Down", "↓", "\x1b[B"],
  ["Right", "→", "\x1b[C"],
  ["Enter", "⏎", "\r"],
];
const STOP_REASONS: Record<number, string> = {
  400: "the terminal refused the input",
  401: "you are no longer identified",
  403: "you may not type here",
};
const OPEN_REASONS: Record<number, string> = {
  404: "it is not one of this project's agents",
  409: "the agent has no running session",
  429: "too many terminals are open on this dashboard",
};
const SCROLLBACK_LINES = 10_000;
const NO_CEILING = "Fleet enforces no token or spend ceiling on a Task: the budget above is a note, not a limit.";

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let refresh: () => void = () => {};
let rerender: () => void = () => {};
let showAgent: (task: string) => void = () => {};

export function initFleetControl(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  refresh: () => void;
  render: () => void;
  showAgent: (task: string) => void;
}) {
  base = options.base;
  notify = options.toast;
  refresh = options.refresh;
  rerender = options.render;
  addEventListener("pagehide", () => {
    docked?.close();
    docked = undefined;
  });
  showAgent = options.showAgent;
  document.addEventListener("input", keepSpawnField);
  document.addEventListener("change", keepSpawnField);
  document.addEventListener("compositionstart", keepSpawnField);
  document.addEventListener("compositionend", keepSpawnField);
}

const SECRET_KEYS = [SECRET_KEY, LEGACY_SECRET_KEY];

function secret(): string {
  try {
    for (const store of [sessionStorage, localStorage])
      for (const key of SECRET_KEYS) {
        const kept = store.getItem(key);
        if (kept) return kept;
      }
  } catch {}
  return "";
}

function dropRefused(given: string) {
  if (given && secret() === given) forgetSecret();
}

function forgetSecret() {
  try {
    for (const store of [sessionStorage, localStorage]) for (const key of SECRET_KEYS) store.removeItem(key);
  } catch {}
}

function headers(type?: string): Record<string, string> {
  const given = secret();
  return {
    "X-Thurcast-Fleet": "1",
    ...(type ? { "Content-Type": type } : {}),
    ...(given ? { "X-Thurcast-Secret": given } : {}),
  };
}

function dialog(html: string, className = ""): HTMLDialogElement {
  const el = document.createElement("dialog");
  el.className = `fleet-dialog ${className}`.trim();
  el.innerHTML = `<form method="dialog">${html}</form>`;
  el.addEventListener("close", () => el.remove());
  document.body.append(el);
  el.showModal();
  return el;
}

export type ChooseOptions = { className?: string; labelledBy?: string; confirmDisabled?: boolean };

export function choose(
  html: string,
  confirm: string,
  options: ChooseOptions = {},
): Promise<HTMLFormElement | undefined> {
  return new Promise((resolve) => {
    const el = dialog(
      `${html}<div class="fleet-dialog-actions"><button class="btn ghost" type="button" value="cancel">Cancel</button><button class="btn approve" value="ok"${options.confirmDisabled ? " disabled" : ""}>${esc(confirm)}</button></div>`,
      options.className,
    );
    if (options.labelledBy) el.setAttribute("aria-labelledby", options.labelledBy);
    el.querySelector("button[value=cancel]")?.addEventListener("click", () => el.close("cancel"));
    el.addEventListener("close", () =>
      resolve(el.returnValue === "ok" ? (el.querySelector("form") ?? undefined) : undefined),
    );
  });
}

async function askSecret(refused = false): Promise<boolean> {
  const form = await choose(
    `<h3>Enter the dashboard secret</h3>${refused ? `<p role="alert">That secret was not accepted.</p>` : ""}<p>It is the content of the file that <code class="mono">access.secret_file</code> names in the dashboard's config, on the machine that runs the dashboard.</p><label>Secret <input type="password" name="secret" autocomplete="off" required autofocus></label><label class="secret-keep"><input type="checkbox" name="keep" checked> Keep it in this browser</label>`,
    "Use it",
  );
  const field = (name: string) => form?.elements.namedItem(name) as HTMLInputElement | null;
  const value = field("secret")?.value.trim();
  if (!value) return false;
  try {
    (field("keep")?.checked ? localStorage : sessionStorage).setItem(SECRET_KEY, value);
  } catch {
    return false;
  }
  return true;
}

function typeOf(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  return body instanceof Blob ? "application/octet-stream" : "application/json";
}

export async function controlled(url: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  for (;;) {
    const given = secret();
    const res = await fetch(url, {
      method: init.method ?? "POST",
      headers: headers(typeOf(init.body)),
      body: init.body === undefined || init.body instanceof Blob ? init.body : JSON.stringify(init.body),
    });
    if (res.status !== 401) return res;
    dropRefused(given);
    if (!(await askSecret(given !== ""))) return res;
  }
}

const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
  controlled(`${base}/api/fleet/${path}`, init);

async function post(path: string, body: unknown, done: string): Promise<unknown> {
  const res = await call(path, { body }).catch(() => undefined);
  if (!res) {
    notify("No answer from the dashboard: check the agents before trying again", "error");
    return undefined;
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) {
    notify(data.error ?? `Fleet refused: ${res.status}`, "error");
    return undefined;
  }
  notify(done);
  refresh();
  return data;
}

const limitsTable = (tasks: Limits[]) =>
  `<table class="fleet-limits"><thead><tr><th>Task</th><th>Harness</th><th>Model</th><th>Host</th><th>Pauses after idle</th></tr></thead><tbody>${tasks
    .map(
      (t) =>
        `<tr><td class="mono">${esc(t.name)}</td><td>${esc(t.harness || (t.configRef ? `from ${t.configRef}` : "default"))}</td><td>${esc(t.model || (t.configRef ? `from ${t.configRef}` : "default"))}</td><td>${esc(t.host || "local")}</td><td>${t.pauseAfterMs ? `${Math.round(t.pauseAfterMs / 60000)} min` : "never"}</td></tr>`,
    )
    .join("")}</tbody></table>`;

export const attentionText = (task: string) => `${task} waits on you: a permission prompt. Answer in the terminal.`;

const watchers = new Set<(tasks: WatchedTask[]) => void>();
let watched: WatchedTask[] = [];

export const terminalOpen = () => watchers.size > 0;

export function announceTasks(tasks: WatchedTask[]) {
  watched = tasks;
  for (const watcher of watchers) watcher(tasks);
}

const RECOMMENDS = /\brecommend/i;
export const ACCEPT_TEXT = "Go with your recommendation.";

export function questionActions(
  control: FleetControl | undefined,
  task: string,
  question: { id: string; text: string },
) {
  if (!control?.orchestration) return "";
  const data = `data-task="${esc(task)}" data-question="${esc(question.id)}"`;
  return `${RECOMMENDS.test(question.text) ? `<button class="btn" data-action="agent-accept" ${data}>Accept its recommendation</button>` : ""}<button class="btn ghost" data-action="fleet-answer" ${data}>Write an answer</button>`;
}

export function agentControls(control: FleetControl | undefined, task: { name: string; paused: boolean }) {
  if (!control?.orchestration) return "";
  const name = esc(task.name);
  return `<button class="btn ghost" data-action="fleet-send" data-task="${name}">Message</button>${
    task.paused
      ? `<button class="btn ghost" data-action="fleet-wake" data-task="${name}">Wake</button>`
      : `<button class="btn ghost" data-action="fleet-pause" data-task="${name}">Pause</button>`
  }`;
}

export const newAgentButton = (orchestration: boolean | undefined, action = "spawn-new", expanded = "") =>
  orchestration
    ? `<button type="button" class="btn approve" data-action="${action}"${expanded}>New agent</button>`
    : `<button type="button" class="btn approve main-action" disabled aria-describedby="new-agent-off">New agent</button><p id="new-agent-off" class="action-reason muted">Turn on Fleet actions in Agents and access to start one.</p>`;

export const spawnControl = (control: FleetControl | undefined) =>
  control?.orchestration && spawn.open
    ? `<button class="btn ghost" data-action="spawn-close" aria-expanded="true">Close</button>`
    : newAgentButton(control?.orchestration, "spawn-open", ` aria-expanded="false"`);

type Spawn = {
  open: boolean;
  templates?: Template[];
  chosen: string;
  values: Record<string, string>;
  created?: Started & { names: string[] };
  busy: boolean;
};
const spawn: Spawn = { open: false, chosen: "", values: {}, busy: false };
const randomSuffix = () => Math.random().toString(16).slice(2, 6);

let composingField: Element | undefined;

export const composing = () => composingField?.isConnected === true;

function keepSpawnField(event: Event) {
  const field = event.target;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement) || !field.closest(".spawn")) return;
  spawn.values[field.name] = field.value;
  if (event.type === "compositionstart") composingField = field;
  if (event.type === "compositionend") composingField = undefined;
  if (composingField === field) return;
  rerender();
}

function pickTemplate(name: string) {
  spawn.chosen = name;
  spawn.created = undefined;
  const template = spawn.templates?.find((t) => t.name === name);
  spawn.values = template?.builtIn
    ? { name: `${name}-${randomSuffix()}`, stage: "", assets: "" }
    : Object.fromEntries((template?.variables ?? []).map((v) => [v, ""]));
}

async function openSpawn() {
  spawn.open = true;
  rerender();
  const res = await call("templates", { method: "GET" }).catch(() => undefined);
  if (!res?.ok) {
    spawn.open = false;
    rerender();
    return notify(`No templates: ${res ? res.status : "no answer"}`, "error");
  }
  spawn.templates = ((await res.json()) as { templates: Template[] }).templates;
  if (!spawn.templates.some((t) => t.name === spawn.chosen)) pickTemplate(spawn.templates[0]?.name ?? "");
  rerender();
}

const field = (label: string, control: string) =>
  `<label class="spawn-field"><span>${esc(label)}</span>${control}</label>`;

function spawnFields(template: Template, context: SpawnContext) {
  const value = (name: string) => esc(spawn.values[name] ?? "");
  const locked = spawn.created || spawn.busy ? " disabled" : "";
  if (!template.builtIn)
    return template.variables
      .map((v) => field(v, `<input id="spawn-${esc(v)}" name="${esc(v)}" value="${value(v)}"${locked}>`))
      .join("");
  return [
    field(
      "Assets it works on, separated by commas",
      `<input id="spawn-assets" name="assets" value="${value("assets")}" placeholder="chest, potion"${locked}>`,
    ),
    field(
      "Stage",
      `<select id="spawn-stage" name="stage"${locked}>${context.stages
        .map(
          (s) =>
            `<option value="${esc(s.id)}"${s.id === spawn.values.stage ? " selected" : ""}>${esc(s.label)}</option>`,
        )
        .join("")}</select>`,
    ),
    field("Task name", `<input id="spawn-name" name="name" class="mono" value="${value("name")}"${locked}>`),
  ].join("");
}

function manifestText(template: Template, context: SpawnContext) {
  const rows: [string, string][] = template.builtIn
    ? [
        ["template", template.name],
        ["name", spawn.values.name ?? ""],
        ["project", context.project],
        [
          "assets",
          (spawn.values.assets ?? "")
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean)
            .join(", ") || "none yet",
        ],
        ["stage", spawn.values.stage ?? ""],
        ["agent cap", `${context.agentCap} per machine`],
        ["budget", template.budget],
      ]
    : [
        ["template", template.name],
        ["project", context.project],
        ...template.variables.map((v): [string, string] => [v, spawn.values[v] ?? ""]),
        ["budget", template.budget || "none given"],
      ];
  return rows.map(([key, value]) => `${key.padEnd(10)} ${value}`).join("\n");
}

export function spawnPanel(control: FleetControl | undefined, context: SpawnContext): string {
  if (!control?.orchestration || !spawn.open) return "";
  if (!spawn.templates)
    return `<section class="spawn panel" aria-busy="true"><p class="note">Loading the templates…</p></section>`;
  const template = spawn.templates.find((t) => t.name === spawn.chosen);
  if (template?.builtIn && !spawn.values.stage && context.stages[0]) spawn.values.stage = context.stages[0].id;
  const tiles = spawn.templates
    .map(
      (t) =>
        `<button type="button" class="spawn-template${t.name === spawn.chosen ? " on" : ""}" data-action="spawn-pick" data-template="${esc(t.name)}" aria-pressed="${t.name === spawn.chosen}"${spawn.created || spawn.busy ? " disabled" : ""}><b>${esc(t.label)}</b>${t.note ? `<span class="note">${esc(t.note)}</span>` : ""}</button>`,
    )
    .join("");
  if (!template)
    return `<section class="spawn panel"><div class="spawn-step"><h2>1 · What should it do?</h2><div class="spawn-templates">${tiles}</div></div></section>`;
  const starts = template.builtIn
    ? `<ul class="spawn-context">${template.context.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`
    : `<div class="spawn-context">${limitsTable(template.tasks)}</div>`;
  const busy = spawn.busy ? " disabled" : "";
  const waitsForStages = template.builtIn && !context.stages.length;
  const actions = spawn.created
    ? `<p class="note spawn-note">Created ${esc(spawn.created.names.join(", "))}, not dispatched: nothing runs until you dispatch it. Dispatch starts the session, which spends tokens. ${esc(NO_CEILING)}</p>
      <div class="spawn-actions"><button class="btn approve" data-action="spawn-dispatch"${busy}>Dispatch</button><button class="btn ghost" data-action="spawn-cancel"${busy}>Cancel, delete it</button></div>`
    : `<p class="note spawn-note">${template.needs ? `Set <code class="mono">${esc(template.needs)}</code> in the dashboard config to create this agent.` : "Creating writes the Task but does not start it."}</p>
      <div class="spawn-actions"><button class="btn approve" data-action="spawn-create"${busy || (waitsForStages || template.needs ? " disabled" : "")}>${waitsForStages ? "Loading the stages…" : "Create, not dispatched"}</button><button class="btn ghost" data-action="spawn-close"${busy}>Cancel</button></div>`;
  return `<section class="spawn panel" aria-label="Spawn an agent">
    <div class="spawn-step"><h2>1 · What should it do?</h2><div class="spawn-templates">${tiles}</div></div>
    <div class="spawn-step"><h2>2 · What it starts with</h2>${starts}${spawnFields(template, context)}</div>
    <div class="spawn-step"><h2>3 · Check, then dispatch</h2><pre class="spawn-manifest mono">${esc(manifestText(template, context))}</pre>${actions}</div>
  </section>`;
}

async function spawnStep(action: "create" | "dispatch" | "cancel") {
  if (spawn.busy) return;
  spawn.busy = true;
  rerender();
  try {
    if (action === "create") {
      const started = (await post(
        "start",
        { template: spawn.chosen, variables: spawn.values },
        "Created, not dispatched",
      )) as Started | undefined;
      if (started) spawn.created = { ...started, names: started.tasks.map((t) => t.name) };
      return;
    }
    const created = spawn.created;
    if (!created) return;
    const res = await call(action, { body: { id: created.id } }).catch(() => undefined);
    if (!res)
      return notify(`No answer from the dashboard: check ${created.names.join(", ")} before trying again`, "error");
    const answer = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 404) {
      spawn.created = undefined;
      if (spawn.templates?.find((t) => t.name === spawn.chosen)?.builtIn)
        spawn.values.name = `${spawn.chosen}-${randomSuffix()}`;
      refresh();
      return notify(
        `The start of ${created.names.join(", ")} expired, so it was not ${action === "dispatch" ? "dispatched" : "deleted"}. It is still in Fleet: dispatch or delete it with fleet.`,
        "error",
      );
    }
    if (!res.ok) return notify(answer.error ?? `Fleet refused: ${res.status}`, "error");
    notify(action === "dispatch" ? "Dispatched" : "Cancelled and deleted");
    refresh();
    spawn.created = undefined;
    spawn.open = false;
    if (action === "dispatch" && created.names[0]) showAgent(created.names[0]);
  } finally {
    spawn.busy = false;
    rerender();
  }
}

async function message(task: string, question?: string) {
  const form = await choose(
    `<h3>${question ? `Answer ${esc(question)}` : "Message"} for ${esc(task)}</h3><p>It goes to the Task's inbox and wakes a paused session, which spends tokens.</p><label>Text <textarea name="text" rows="5" required></textarea></label>`,
    question ? "Send the answer" : "Send",
  );
  const text = (form?.elements.namedItem("text") as HTMLTextAreaElement | null)?.value ?? "";
  if (text.trim()) await post("send", { task, text, ...(question ? { answers: question } : {}) }, "Sent to Fleet");
}

async function accept(task: string, question: string) {
  if (
    await choose(
      `<h3>Accept the recommendation of ${esc(task)}?</h3><p>It answers ${esc(question)} with “${esc(ACCEPT_TEXT)}” and wakes a paused session, which spends tokens.</p>`,
      "Send the answer",
    )
  )
    await post("send", { task, text: ACCEPT_TEXT, answers: question }, "Answered");
}

async function wake(task: string) {
  if (await choose(`<h3>Wake ${esc(task)}?</h3><p>The session runs again and spends tokens.</p>`, "Wake it"))
    await post("wake", { task }, "Woken");
}

function writeSnapshot(term: XTerm, data: string, drawn: (size: Size) => void) {
  const snap = JSON.parse(data) as {
    cols: number;
    rows: number;
    cursor: [number, number];
    normal: string[];
    alternate: string[] | null;
  };
  term.reset();
  term.resize(snap.cols, snap.rows);
  term.write(snap.normal.join("\r\n"));
  if (snap.alternate) term.write(`\x1b[?1049h\x1b[H${snap.alternate.join("\r\n")}`);
  term.write(`\x1b[0m\x1b[${snap.cursor[1] + 1};${snap.cursor[0] + 1}H`, () =>
    drawn({ cols: snap.cols, rows: snap.rows }),
  );
}

function answerNoQueries(term: XTerm) {
  const swallow = () => true;
  const asks = (data: string) => data.includes("?");
  for (const id of [
    { final: "c" },
    { prefix: ">", final: "c" },
    { prefix: "=", final: "c" },
    { final: "n" },
    { prefix: "?", final: "n" },
    { prefix: ">", final: "q" },
    { intermediates: "$", final: "p" },
    { prefix: "?", intermediates: "$", final: "p" },
  ])
    term.parser.registerCsiHandler(id, swallow);
  term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, swallow);
  for (const code of [4, 10, 11, 12]) term.parser.registerOscHandler(code, asks);
}

function bytes(base64: string): Uint8Array {
  const raw = atob(base64);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const waitsOnYou = (tasks: WatchedTask[], task: string) =>
  tasks.some((t) => t.name === task && t.agentState === "attention");

type Docked = { task: string; el: HTMLElement & { terminal?: XTerm }; close: () => void };
let docked: Docked | undefined;
let wide = false;
let full = false;
let focusNext = false;

function reopenTerminal() {
  docked?.close();
  docked = undefined;
  rerender();
}

function followVisibleArea() {
  const area = window.visualViewport;
  if (!area || !docked) return;
  docked.el.style.setProperty("--visible-height", `${area.height}px`);
  docked.el.style.setProperty("--visible-top", `${area.offsetTop}px`);
}
window.visualViewport?.addEventListener("resize", followVisibleArea);
window.visualViewport?.addEventListener("scroll", followVisibleArea);

export const dockFocus = () => {
  const active = document.activeElement;
  return docked && active instanceof HTMLElement && docked.el.contains(active) ? active : undefined;
};

export function dockTerminal(slot: HTMLElement | null, task: string | undefined, focus?: HTMLElement) {
  if (!slot || !task) {
    docked?.close();
    docked = undefined;
    full = false;
    return;
  }
  if (docked?.task !== task) {
    docked?.close();
    full = false;
    docked = openTerminal(task);
  }
  if (docked.el.parentElement !== slot) slot.replaceChildren(docked.el);
  showWidth(slot);
  focus?.focus({ preventScroll: true });
}

function showWidth(inside: Element) {
  inside.closest(".agents")?.classList.toggle("terminal-wide", wide);
  docked?.el.classList.toggle("full", full);
  followVisibleArea();
  const label = (action: string, on: boolean, text: string) => {
    const button = docked?.el.querySelector<HTMLElement>(`[data-action=${action}]`);
    if (!button) return;
    button.textContent = on ? "Docked" : text;
    button.setAttribute("aria-pressed", String(on));
  };
  label("terminal-wide", wide, "Full width");
  label("terminal-full", full, "Full screen");
}

function openTerminal(task: string): Docked {
  const el: Docked["el"] = document.createElement("section");
  el.className = "agent-terminal";
  el.setAttribute("aria-label", `Terminal of ${task}`);
  el.innerHTML = `<header class="agent-terminal-head" tabindex="-1"><span class="mono" aria-hidden="true">&gt;_</span><b>Terminal</b><span class="mono faint">${esc(task)}</span><span class="terminal-mode">connecting…</span><button class="btn ghost" type="button" data-action="terminal-wide" aria-pressed="false">Full width</button><button class="btn ghost" type="button" data-action="terminal-full" aria-pressed="false">Full screen</button></header><div class="terminal-banner" role="status" hidden></div><div class="fleet-terminal"></div><div class="terminal-foot"><p class="terminal-status faint" role="status"></p><button class="btn ghost" type="button" data-action="terminal-forget" hidden>Forget the secret</button></div>`;
  el.querySelector("[data-action=terminal-wide]")?.addEventListener("click", () => {
    wide = !wide;
    showWidth(el);
  });
  el.querySelector("[data-action=terminal-full]")?.addEventListener("click", () => {
    full = !full;
    showWidth(el);
  });
  const alive = { open: true };
  const close = () => {
    alive.open = false;
    for (const done of closers) done();
  };
  const closers: (() => void)[] = [];
  void stream(el, task, alive, closers);
  return { task, el, close };
}

async function stream(el: Docked["el"], task: string, alive: { open: boolean }, closers: (() => void)[]) {
  const holder = el.querySelector<HTMLElement>(".fleet-terminal") as HTMLElement;
  const banner = el.querySelector<HTMLElement>(".terminal-banner") as HTMLElement;
  const status = el.querySelector<HTMLElement>(".terminal-status") as HTMLElement;
  const mode = el.querySelector<HTMLElement>(".terminal-mode") as HTMLElement;
  const head = el.querySelector<HTMLElement>(".agent-terminal-head") as HTMLElement;
  const forget = el.querySelector<HTMLElement>("[data-action=terminal-forget]") as HTMLElement;
  const watcher = (tasks: WatchedTask[]) => {
    banner.hidden = !waitsOnYou(tasks, task);
    banner.textContent = banner.hidden ? "" : attentionText(task);
  };
  watchers.add(watcher);
  watcher(watched);
  closers.push(() => watchers.delete(watcher));
  const fontPx = touchFirst.matches ? TOUCH_FONT_PX : FONT_PX;
  const [{ Terminal }, { FitAddon }, { WebglAddon }] = (await Promise.all([
    import(`${location.origin}/xterm.mjs`),
    import(`${location.origin}/xterm-addon-fit.mjs`),
    import(`${location.origin}/xterm-addon-webgl.mjs`),
    document.fonts.load(`${fontPx}px ${FONT_FAMILY}`).catch(() => undefined),
    document.fonts.load(`bold ${fontPx}px ${FONT_FAMILY}`).catch(() => undefined),
  ])) as unknown as [
    { Terminal: new (options: object) => XTerm },
    { FitAddon: new () => Fitter },
    { WebglAddon: new () => { onContextLoss(listener: () => void): void; dispose(): void } },
  ];
  if (!alive.open) return;
  const term = new Terminal({
    disableStdin: true,
    cursorBlink: false,
    fontFamily: FONT_FAMILY,
    fontSize: fontPx,
    macOptionClickForcesSelection: true,
    scrollback: SCROLLBACK_LINES,
  });
  el.terminal = term;
  const fitter = new FitAddon();
  term.loadAddon(fitter);
  answerNoQueries(term);
  term.open(holder);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {}

  let input: InputState = "connecting";
  let why = "";
  let session = "";
  let connection = new AbortController();
  let sessionSize: Size | undefined;
  let asked: Size | undefined;
  let claimsOnTheirWay: Size[] = [];
  let holdsSize = true;
  let awaitsSnapshot = false;
  let toldFocused = false;
  let refusal: string | undefined;

  const focused = () => holder.contains(document.activeElement);
  const sizeNote = () =>
    holdsSize || !sessionSize ? "" : `Another client sizes this session (${sessionSize.cols}×${sessionSize.rows}) · `;
  const statusText = () => {
    if (input === "live")
      return `${sizeNote()}${
        focused()
          ? `Typing into ${task}${touchFirst.matches ? "" : " · Shift+Esc to leave"}`
          : `Not focused · click to type${holdsSize ? "" : " and fit it here"}`
      }`;
    return why;
  };
  const show = () => {
    const live = input === "live";
    term.options.disableStdin = !live;
    term.options.cursorBlink = live;
    mode.textContent = input === "connecting" ? "connecting…" : input;
    mode.classList.toggle("on", live);
    status.textContent = statusText();
    forget.hidden = !live || !secret();
    holder.classList.toggle("sized-elsewhere", !live || !holdsSize);
    if (live && !el.querySelector(".terminal-line")) el.append(phoneKeys(pressKey), lineField(sendLine));
    if (input === "read-only") for (const bar of el.querySelectorAll(".terminal-keys, .terminal-line")) bar.remove();
    for (const button of el.querySelectorAll<HTMLButtonElement>(".terminal-keys .btn, .terminal-line .btn"))
      button.disabled = !live;
  };
  const become = (next: InputState, reason = "") => {
    input = next;
    why = reason;
    if (next !== "live") {
      waiting.length = 0;
      resizeWanted = undefined;
    }
    show();
  };

  let snapshotsOnTheirWayToTheScreen = 0;
  const drawAt = (size: Size, px: number) => {
    if (snapshotsOnTheirWayToTheScreen) return;
    if (term.options.fontSize !== px) term.options.fontSize = px;
    if (term.cols !== size.cols || term.rows !== size.rows) term.resize(size.cols, size.rows);
  };
  const drawAtTheSessionSize = () => {
    const drawn = holder.querySelector<HTMLElement>(".xterm");
    const screen = holder.querySelector<HTMLElement>(".xterm-screen");
    if (!sessionSize || !drawn || !screen || !holder.clientWidth) return;
    drawAt(sessionSize, fontPx);
    const room = getComputedStyle(drawn);
    const width = holder.clientWidth - parseFloat(room.paddingLeft) - parseFloat(room.paddingRight);
    const height = holder.clientHeight - parseFloat(room.paddingTop) - parseFloat(room.paddingBottom);
    const scale = Math.min(width / screen.offsetWidth, height / screen.offsetHeight);
    let px = Math.min(LARGEST_FONT_PX, Math.max(SMALLEST_FONT_PX, Math.floor(fontPx * scale)));
    drawAt(sessionSize, px);
    while (px > SMALLEST_FONT_PX && (screen.offsetWidth > width || screen.offsetHeight > height))
      drawAt(sessionSize, --px);
  };
  const fitSessionToPane = () => {
    if (!holder.clientWidth || !holder.clientHeight) return;
    term.options.fontSize = fontPx;
    const room = fitter.proposeDimensions();
    if (!room) return;
    const size = { cols: Math.max(SMALLEST_SIDE, room.cols), rows: Math.max(SMALLEST_SIDE, room.rows) };
    holdsSize = true;
    drawAt(size, fontPx);
    show();
    if (sameSize(asked, size)) return;
    asked = size;
    resizeWanted = size;
    schedule();
  };
  const refit = () => (input === "live" && holdsSize && !awaitsSnapshot ? fitSessionToPane() : drawAtTheSessionSize());
  const takeSizeBack = () => {
    if (input !== "live" || holdsSize) return;
    asked = undefined;
    fitSessionToPane();
  };
  const sizeShown = (size: Size) => {
    const moved = sessionSize && !sameSize(sessionSize, size);
    sessionSize = size;
    awaitsSnapshot = false;
    claimsOnTheirWay = claimsOnTheirWay.slice(claimsOnTheirWay.findIndex((claim) => sameSize(claim, size)) + 1);
    if (moved && !claimsOnTheirWay.length) holdsSize = false;
    refit();
    show();
  };
  const sizeChanged = (size: Size) => {
    if (sameSize(sessionSize, size)) return;
    sessionSize = size;
    const granted = claimsOnTheirWay.findIndex((claim) => sameSize(claim, size));
    claimsOnTheirWay = claimsOnTheirWay.slice(granted + 1);
    holdsSize = granted >= 0;
    refit();
    show();
  };

  const waiting: Typed[] = [];
  let resizeWanted: Size | undefined;
  let flushing = false;
  let paused = false;
  let warned = false;
  const post = (body: object) =>
    fetch(`${base}/api/fleet/terminal/input`, {
      method: "POST",
      headers: headers("application/json"),
      body: JSON.stringify({ id: session, ...body }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    }).then(
      (res) => res.status,
      () => 0,
    );
  const deliver = async (body: object, over: AbortSignal) => {
    for (let wait = RETRY_FIRST_MS; ; wait = Math.min(wait * 2, RETRY_LAST_MS)) {
      const code = await post(body);
      if (over.aborted) return false;
      if (code >= 200 && code < 300) return true;
      if (code === 0 || code === 404) {
        connection.abort();
        return false;
      }
      if (!RETRYABLE.has(code)) {
        refusal = `Typing stopped: ${stopReason(code)}`;
        connection.abort();
        return false;
      }
      if (!warned) notify("The terminal is not taking your typing; retrying", "error");
      warned = true;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (over.aborted) return false;
    }
  };
  const hasWork = () =>
    alive.open && input === "live" && !connection.signal.aborted && (waiting.length > 0 || resizeWanted !== undefined);
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    while (hasWork()) {
      const body = { ...waiting.shift(), ...(resizeWanted ? { resize: resizeWanted } : {}) };
      if (resizeWanted && (claimsOnTheirWay.length || !sameSize(resizeWanted, sessionSize)))
        claimsOnTheirWay.push(resizeWanted);
      resizeWanted = undefined;
      paused = false;
      if (!(await deliver(body, connection.signal))) break;
    }
    flushing = false;
    if (hasWork()) schedule();
  };
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      void flush();
    });
  };
  const queue = (next: Typed): boolean => {
    if (input !== "live") return false;
    const size = (typed: Typed) => ("input" in typed ? typed.input : typed.paste).length;
    if (size(next) > MAX_BUFFER_CHARS) {
      notify("That text is too large to send at once", "error");
      return false;
    }
    if (waiting.reduce((sum, typed) => sum + size(typed), size(next)) > MAX_BUFFER_CHARS) {
      if (!paused) notify("Typing paused: the session is not keeping up", "error");
      paused = true;
      return false;
    }
    const last = waiting.at(-1);
    if (last && "input" in last && "input" in next) last.input += next.input;
    else waiting.push(next);
    schedule();
    return true;
  };
  const type = (data: string) => {
    takeSizeBack();
    return queue({ input: data });
  };
  const paste = (text: string) => {
    if (!text) return false;
    takeSizeBack();
    return queue({ paste: text });
  };
  const tellFocus = (gained: boolean) => {
    if (gained === toldFocused || (gained && !focused())) return;
    toldFocused = queue({ input: gained ? FOCUS_GAINED : FOCUS_LOST }) && gained;
  };
  const send = (data: string) => {
    if (data === FOCUS_GAINED || data === FOCUS_LOST) tellFocus(data === FOCUS_GAINED);
    else if (!data.startsWith(MOUSE_REPORT)) type(data);
    else if (!data.startsWith(HOVER_REPORT) || focused()) queue({ input: data });
  };
  const pressKey = (label: string, bytes: string) =>
    type(
      ARROWS.has(label) && term.modes.applicationCursorKeysMode
        ? bytes.replace(ARROW_PREFIX, APPLICATION_ARROW_PREFIX)
        : bytes,
    );
  const sendLine = (text: string) => (text.includes("\n") ? paste(text) && type("\r") : type(`${text}\r`));

  term.onData(send);
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      term.blur();
      head.focus();
      return false;
    }
    if (event.ctrlKey && event.shiftKey && event.code === "KeyC") {
      event.preventDefault();
      if (term.hasSelection()) document.execCommand("copy");
      return false;
    }
    return !(event.ctrlKey && !event.altKey && event.code === "KeyV");
  });
  holder.addEventListener(
    "paste",
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      paste(event.clipboardData?.getData("text/plain") ?? "");
    },
    true,
  );
  holder.addEventListener("focusin", show);
  holder.addEventListener("focusout", () => setTimeout(show, 0));
  holder.addEventListener("click", () => {
    if (input === "locked") void unlock();
    else if (input === "live") {
      takeSizeBack();
      term.focus();
    }
  });
  scrollByTouch(holder);
  forget.addEventListener("click", () => {
    forgetSecret();
    reopenTerminal();
  });

  let debounce: ReturnType<typeof setTimeout> | undefined;
  const observer = new ResizeObserver(() => {
    clearTimeout(debounce);
    debounce = setTimeout(refit, RESIZE_DEBOUNCE_MS);
  });
  observer.observe(holder);
  closers.push(() => {
    clearTimeout(debounce);
    observer.disconnect();
    connection.abort();
    term.dispose();
  });

  const received = (event: string | undefined, data: string): StreamEnd | undefined => {
    if (event === "ready") {
      const ready = JSON.parse(data) as { id: string; typing: boolean };
      session = ready.id;
      asked = undefined;
      claimsOnTheirWay = [];
      toldFocused = false;
      if (ready.typing) {
        const typingHere = document.hasFocus() && el.contains(document.activeElement);
        if (typingHere) sessionSize = undefined;
        awaitsSnapshot = sessionSize !== undefined;
        become("live");
        if (!awaitsSnapshot) fitSessionToPane();
      } else
        become("read-only", "Read-only: terminal_input is off in the dashboard's config, so only the app may type");
      if (focusNext) term.focus();
      focusNext = false;
    } else if (event === "snapshot") {
      snapshotsOnTheirWayToTheScreen++;
      try {
        writeSnapshot(term, data, (size) => {
          if (--snapshotsOnTheirWayToTheScreen) return;
          sizeShown(size);
        });
      } catch (unreadable) {
        snapshotsOnTheirWayToTheScreen--;
        throw unreadable;
      }
    } else if (event === "output") term.write(bytes(data));
    else if (event === "resized") term.write("", () => sizeChanged(JSON.parse(data) as Size));
    else if (event === "elsewhere") {
      if (!(JSON.parse(data) as { elsewhere: boolean }).elsewhere) takeSizeBack();
    } else if (event === "exit") return { why: "The session ended", again: false };
    return undefined;
  };
  const follow = async (): Promise<StreamEnd> => {
    connection = new AbortController();
    const { signal } = connection;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => connection.abort(), SILENCE_MS);
    };
    heard();
    let opened = false;
    const given = secret();
    try {
      const res = await fetch(`${base}/api/fleet/terminal?task=${encodeURIComponent(task)}`, {
        headers: headers(),
        signal,
      });
      if (res.status === 401) {
        dropRefused(given);
        return {
          why: `Locked: ${given ? "the secret was not accepted" : "this browser has not given the dashboard secret"} · click to enter it`,
          again: false,
          locked: true,
        };
      }
      if (!res.ok || !res.body)
        return {
          why: `The session did not open: ${OPEN_REASONS[res.status] ?? `the dashboard answered ${res.status}`}`,
          again: res.status >= 500 || res.status === 429 || res.status === 409,
        };
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        heard();
        pending += value;
        for (let end = pending.indexOf("\n\n"); end >= 0; end = pending.indexOf("\n\n")) {
          const block = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const event = /^event: (\w+)$/m.exec(block)?.[1];
          opened ||= event === "snapshot";
          const over = received(event, /^data: (.*)$/m.exec(block)?.[1] ?? "");
          if (over) return over;
        }
      }
    } catch {
    } finally {
      clearTimeout(silence);
      connection.abort();
    }
    return refusal ? { why: refusal, again: false } : { why: "The connection dropped", again: true, opened };
  };
  const unlock = async () => {
    if (!(await askSecret()) || !alive.open) return;
    focusNext = true;
    reopenTerminal();
  };

  show();
  for (let wait = RECONNECT_FIRST_MS; ; ) {
    const end = await follow();
    if (!alive.open) return;
    if (end.locked) return become("locked", end.why);
    if (!end.again) {
      become("disconnected", `${end.why} · Reconnect to open it again`);
      return offerReconnect(head);
    }
    if (end.opened) wait = RECONNECT_FIRST_MS;
    become("disconnected", `${end.why} · trying again…`);
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, RECONNECT_LAST_MS);
    if (document.hidden)
      await new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true }));
    if (!alive.open) return;
  }
}

const sameSize = (a: Size | undefined, b: Size | undefined) => a?.cols === b?.cols && a?.rows === b?.rows;

const stopReason = (code: number) =>
  STOP_REASONS[code] ?? (code >= 500 ? `the server failed (${code})` : `the terminal refused it (${code})`);

function scrollByTouch(holder: HTMLElement) {
  let from: number | undefined;
  holder.addEventListener("touchstart", (event) => {
    from =
      event.touches.length === 1 && !holder.classList.contains("sized-elsewhere")
        ? event.touches[0].clientY
        : undefined;
  });
  holder.addEventListener("touchmove", (event) => {
    if (from === undefined) return;
    const { clientX, clientY } = event.touches[0];
    const wheel = { deltaY: from - clientY, clientX, clientY, bubbles: true, cancelable: true };
    from = clientY;
    holder.querySelector(".xterm-screen")?.dispatchEvent(new WheelEvent("wheel", wheel));
  });
}

function phoneKeys(press: (label: string, bytes: string) => unknown): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "terminal-keys";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Terminal keys");
  for (const [label, face, bytes] of PHONE_KEYS) {
    const key = document.createElement("button");
    key.type = "button";
    key.className = "btn ghost";
    key.textContent = face;
    key.setAttribute("aria-label", label);
    key.addEventListener("mousedown", (event) => event.preventDefault());
    key.addEventListener("click", () => press(label, bytes));
    bar.append(key);
  }
  return bar;
}

function offerReconnect(head: HTMLElement) {
  if (head.querySelector("[data-action=terminal-reconnect]")) return;
  head.insertAdjacentHTML("beforeend", `<button class="btn ghost" data-action="terminal-reconnect">Reconnect</button>`);
}

function lineField(send: (text: string) => boolean): HTMLFormElement {
  const form = document.createElement("form");
  form.className = "terminal-line";
  form.innerHTML = `<span class="mono" aria-hidden="true">&gt;</span><textarea name="line" rows="1" autocomplete="off" enterkeyhint="send" aria-label="A line to send to the agent" placeholder="Type a line"></textarea><button class="btn send">Send</button>`;
  const field = form.elements.namedItem("line") as HTMLTextAreaElement;
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    form.requestSubmit();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (send(field.value)) field.value = "";
  });
  return form;
}

export function handleFleetAction(action: string | undefined, target: HTMLElement): boolean {
  const task = target.closest<HTMLElement>("[data-task]")?.dataset.task ?? "";
  const question = target.closest<HTMLElement>("[data-question]")?.dataset.question;
  if (action === "terminal-reconnect") {
    reopenTerminal();
    document.querySelector<HTMLElement>(".agent-terminal-head")?.focus();
  } else if (action === "fleet-answer") void message(task, question);
  else if (action === "agent-accept" && question) void accept(task, question);
  else if (action === "fleet-send") void message(task);
  else if (action === "fleet-pause") void post("pause", { task }, "Paused");
  else if (action === "fleet-wake") void wake(task);
  else if (action === "spawn-open") void openSpawn();
  else if (action === "spawn-close") {
    spawn.open = false;
    rerender();
  } else if (action === "spawn-pick") {
    pickTemplate(target.closest<HTMLElement>("[data-template]")?.dataset.template ?? "");
    rerender();
  } else if (action === "spawn-create") void spawnStep("create");
  else if (action === "spawn-dispatch") void spawnStep("dispatch");
  else if (action === "spawn-cancel") void spawnStep("cancel");
  else return false;
  return true;
}
