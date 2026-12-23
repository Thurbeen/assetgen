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
  write(data: string | Uint8Array): void;
  reset(): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  blur(): void;
  dispose(): void;
  loadAddon(addon: unknown): void;
  onData(listener: (data: string) => void): void;
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
  hasSelection(): boolean;
  getSelection(): string;
  buffer: {
    active: { length: number; getLine(index: number): { translateToString(trim: boolean): string } | undefined };
  };
};
type Fitter = { proposeDimensions(): { cols: number; rows: number } | undefined; fit(): void };
type WatchedTask = { name: string; agentState: string };

const SECRET_KEY = "thurcast-fleet-secret";
const LEGACY_SECRET_KEY = "assetsmith-fleet-secret";
const TERMINAL_COLS = 120;
const TERMINAL_ROWS = 36;
const RESIZE_DEBOUNCE_MS = 150;
const RETRY_FIRST_MS = 200;
const RETRY_LAST_MS = 3000;
const POST_TIMEOUT_MS = 5000;
const MAX_BUFFER_CHARS = 64 * 1024;
const RETRYABLE = new Set([429, 503]);
const STOP_REASONS: Record<number, string> = {
  400: "the terminal refused the input",
  401: "you are no longer identified",
  403: "you may not type here",
  404: "the session is gone",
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

function secret(): string {
  try {
    return sessionStorage.getItem(SECRET_KEY) ?? sessionStorage.getItem(LEGACY_SECRET_KEY) ?? "";
  } catch {
    return "";
  }
}

function headers(json: boolean): Record<string, string> {
  const given = secret();
  return {
    "X-Thurcast-Fleet": "1",
    ...(json ? { "Content-Type": "application/json" } : {}),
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

export type ChooseOptions = { className?: string; confirmDisabled?: boolean };

export function choose(
  html: string,
  confirm: string,
  options: ChooseOptions = {},
): Promise<HTMLFormElement | undefined> {
  return new Promise((resolve) => {
    const el = dialog(
      `${html}<div class="fleet-dialog-actions"><button class="btn ghost" value="cancel">Cancel</button><button class="btn approve" value="ok"${options.confirmDisabled ? " disabled" : ""}>${esc(confirm)}</button></div>`,
      options.className,
    );
    el.addEventListener("close", () =>
      resolve(el.returnValue === "ok" ? (el.querySelector("form") ?? undefined) : undefined),
    );
  });
}

async function askSecret(): Promise<boolean> {
  const form = await choose(
    `<h3>Who is acting?</h3><p>Enter the dashboard secret. It is kept in this tab only.</p><label>Secret <input type="password" name="secret" autocomplete="off" required></label>`,
    "Use it",
  );
  const value = (form?.elements.namedItem("secret") as HTMLInputElement | null)?.value ?? "";
  if (!value) return false;
  try {
    sessionStorage.setItem(SECRET_KEY, value);
  } catch {
    return false;
  }
  return true;
}

export async function controlled(url: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const send = () =>
    fetch(url, {
      method: init.method ?? "POST",
      headers: headers(init.body !== undefined),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const res = await send();
  if (res.status !== 401) return res;
  return (await askSecret()) ? send() : res;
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
        ["agent cap", `${context.agentCap} per run`],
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

function writeSnapshot(term: XTerm, data: string) {
  const snap = JSON.parse(data) as {
    cols: number;
    rows: number;
    cursor: [number, number];
    normal: string[];
    alternate: string[] | null;
  };
  term.reset();
  term.resize(snap.cols, snap.rows);
  term.write((snap.alternate ?? snap.normal).join("\r\n"));
  term.write(`\x1b[${snap.cursor[1] + 1};${snap.cursor[0] + 1}H`);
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
  el.innerHTML = `<header class="agent-terminal-head" tabindex="-1"><span class="mono" aria-hidden="true">&gt;_</span><b>Terminal</b><span class="mono faint">${esc(task)}</span><span class="terminal-mode">connecting…</span><button class="btn ghost" type="button" data-action="terminal-type" hidden>Type into this session</button><button class="btn ghost" type="button" data-action="terminal-wide" aria-pressed="false">Full width</button><button class="btn ghost" type="button" data-action="terminal-full" aria-pressed="false">Full screen</button></header><div class="terminal-banner" role="status" hidden></div><div class="fleet-terminal"></div><p class="terminal-status faint"></p>`;
  el.querySelector("[data-action=terminal-wide]")?.addEventListener("click", () => {
    wide = !wide;
    showWidth(el);
  });
  el.querySelector("[data-action=terminal-full]")?.addEventListener("click", () => {
    full = !full;
    showWidth(el);
  });
  const alive = { open: true };
  const abort = new AbortController();
  const close = () => {
    alive.open = false;
    abort.abort();
    for (const done of closers) done();
  };
  const closers: (() => void)[] = [];
  void stream(el, task, alive, abort, closers);
  return { task, el, close };
}

async function stream(
  el: Docked["el"],
  task: string,
  alive: { open: boolean },
  abort: AbortController,
  closers: (() => void)[],
) {
  const holder = el.querySelector<HTMLElement>(".fleet-terminal") as HTMLElement;
  const banner = el.querySelector<HTMLElement>(".terminal-banner") as HTMLElement;
  const status = el.querySelector<HTMLElement>(".terminal-status") as HTMLElement;
  const mode = el.querySelector<HTMLElement>(".terminal-mode") as HTMLElement;
  const head = el.querySelector<HTMLElement>(".agent-terminal-head") as HTMLElement;
  const watcher = (tasks: WatchedTask[]) => {
    banner.hidden = !waitsOnYou(tasks, task);
    banner.textContent = banner.hidden ? "" : attentionText(task);
  };
  watchers.add(watcher);
  watcher(watched);
  closers.push(() => watchers.delete(watcher));
  const [{ Terminal }, { FitAddon }, { WebglAddon }] = (await Promise.all([
    import(`${location.origin}/xterm.mjs`),
    import(`${location.origin}/xterm-addon-fit.mjs`),
    import(`${location.origin}/xterm-addon-webgl.mjs`),
  ])) as [
    { Terminal: new (options: object) => XTerm },
    { FitAddon: new () => Fitter },
    { WebglAddon: new () => { onContextLoss(listener: () => void): void; dispose(): void } },
  ];
  if (!alive.open) return;
  const term = new Terminal({
    disableStdin: true,
    cursorBlink: false,
    cols: TERMINAL_COLS,
    rows: TERMINAL_ROWS,
    scrollback: SCROLLBACK_LINES,
  });
  el.terminal = term;
  const fitter = new FitAddon();
  term.loadAddon(fitter);
  term.open(holder);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {}
  fitter.fit();
  let allowed = false;
  let typing = false;
  let stopped = false;
  let session = "";
  const focused = () => holder.contains(document.activeElement);
  const showStatus = () => {
    if (stopped) return;
    status.textContent = !typing
      ? ""
      : focused()
        ? `Typing into ${task} · Shift+Esc to leave`
        : "Not focused · click to type";
  };
  holder.addEventListener("focusin", showStatus);
  holder.addEventListener("focusout", () => setTimeout(showStatus, 0));
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      term.blur();
      head.focus();
      return false;
    }
    if (event.ctrlKey && event.shiftKey && event.code === "KeyC") {
      if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection());
      return false;
    }
    return !(event.ctrlKey && event.shiftKey && event.code === "KeyV");
  });
  const post = (body: object) =>
    fetch(`${base}/api/fleet/terminal/input`, {
      method: "POST",
      headers: headers(true),
      body: JSON.stringify({ id: session, ...body }),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    }).then(
      (res) => res.status,
      () => 0,
    );
  const stop = (reason: string) => {
    stopped = true;
    typing = false;
    switchButton.hidden = true;
    term.options.disableStdin = true;
    term.options.cursorBlink = false;
    status.textContent = `Typing stopped: ${reason} · Reconnect to type again`;
    el.querySelector(".terminal-line")?.remove();
    offerReconnect(head);
  };
  const disconnect = (reason: string) => {
    if (!alive.open) return;
    stop(reason);
    mode.textContent = "disconnected";
    mode.classList.remove("on");
    status.textContent = `${reason[0].toUpperCase()}${reason.slice(1)} · Reconnect to open it again`;
  };
  const stopReason = (code: number) =>
    code === 0
      ? "the connection dropped"
      : (STOP_REASONS[code] ?? (code >= 500 ? `the server failed (${code})` : `the terminal refused it (${code})`));
  let buffer = "";
  let resizeWanted: { rows: number; cols: number } | undefined;
  let flushing = false;
  let paused = false;
  let warned = false;
  const deliver = async (body: object) => {
    for (let wait = RETRY_FIRST_MS; ; wait = Math.min(wait * 2, RETRY_LAST_MS)) {
      const code = await post(body);
      if (code >= 200 && code < 300) return true;
      if (!RETRYABLE.has(code)) {
        stop(stopReason(code));
        return false;
      }
      if (!warned) notify("The terminal is not taking your typing; retrying", "error");
      warned = true;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (!alive.open) return false;
    }
  };
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    while (alive.open && !stopped && (buffer || resizeWanted)) {
      const body = { ...(buffer ? { input: buffer } : {}), ...(resizeWanted ? { resize: resizeWanted } : {}) };
      buffer = "";
      resizeWanted = undefined;
      paused = false;
      if (!(await deliver(body))) break;
    }
    flushing = false;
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
  const send = (data: string) => {
    if (!typing || stopped) return;
    if (buffer.length + data.length > MAX_BUFFER_CHARS) {
      if (!paused) notify("Typing paused: the session is not keeping up", "error");
      paused = true;
      return;
    }
    buffer += data;
    schedule();
  };
  term.onData(send);
  const drawn = holder.querySelector<HTMLElement>(".xterm");
  const scaleToFit = () => {
    const screen = holder.querySelector<HTMLElement>(".xterm-screen");
    if (!drawn || !screen?.offsetWidth || !screen.offsetHeight) return;
    const room = getComputedStyle(holder);
    const width = holder.clientWidth - parseFloat(room.paddingLeft) - parseFloat(room.paddingRight);
    const height = holder.clientHeight - parseFloat(room.paddingTop) - parseFloat(room.paddingBottom);
    const scale = Math.min(1, width / screen.offsetWidth, height / screen.offsetHeight);
    drawn.style.transformOrigin = "0 0";
    drawn.style.transform = scale < 1 ? `scale(${scale})` : "";
  };
  const takeTheDock = () => {
    const size = fitter.proposeDimensions();
    if (!size || !session) return;
    term.resize(size.cols, size.rows);
    scaleToFit();
    resizeWanted = { rows: size.rows, cols: size.cols };
    schedule();
  };
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const observer = new ResizeObserver(() => {
    clearTimeout(debounce);
    debounce = setTimeout(() => (typing ? takeTheDock() : scaleToFit()), RESIZE_DEBOUNCE_MS);
  });
  const switchButton = head.querySelector<HTMLButtonElement>("[data-action=terminal-type]") as HTMLButtonElement;
  const showTyping = () => {
    term.options.disableStdin = !typing;
    term.options.cursorBlink = typing;
    mode.textContent = typing ? "typing on · sent through Fleet" : "read-only";
    mode.classList.toggle("on", typing);
    switchButton.hidden = !allowed || stopped;
    switchButton.textContent = typing ? "Stop typing" : "Type into this session";
    switchButton.setAttribute("aria-pressed", String(typing));
    if (typing && !el.querySelector(".terminal-line")) el.append(lineField(send));
    if (!typing) el.querySelector(".terminal-line")?.remove();
    showStatus();
  };
  const toggleTyping = async () => {
    if (!typing) {
      const sure = await choose(
        `<h3>Type into ${esc(task)}?</h3><p>Every key goes straight to the agent's session, as if you sat at its terminal. What you type can wake it and spend tokens. The session takes this terminal's size.</p>`,
        "Type into it",
      );
      if (!sure || !alive.open || stopped) return;
    }
    typing = !typing;
    showTyping();
    if (typing) {
      takeTheDock();
      term.focus();
    }
  };
  switchButton.addEventListener("click", () => void toggleTyping());
  observer.observe(holder);
  closers.push(() => {
    clearTimeout(debounce);
    observer.disconnect();
    term.dispose();
  });
  const open = () =>
    fetch(`${base}/api/fleet/terminal?task=${encodeURIComponent(task)}`, {
      headers: headers(false),
      signal: abort.signal,
    });
  let res = await open().catch(() => undefined);
  if (res?.status === 401 && (await askSecret())) res = await open().catch(() => undefined);
  if (!alive.open) return;
  if (!res?.ok || !res.body) {
    term.write(`Could not open the session: ${res ? res.status : "no answer"}\r\n`);
    disconnect(`the session did not open (${res ? res.status : "no answer"})`);
    return;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  for (;;) {
    const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
    if (done) break;
    pending += value;
    let end = pending.indexOf("\n\n");
    while (end >= 0) {
      const block = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const event = /^event: (\w+)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "";
      if (event === "ready") {
        const ready = JSON.parse(data) as { id: string; typing: boolean; app?: boolean };
        session = ready.id;
        allowed = ready.typing;
        typing = allowed && ready.app === true;
        showTyping();
        if (typing) takeTheDock();
      } else if (event === "snapshot") {
        writeSnapshot(term, data);
        scaleToFit();
      } else if (event === "output") term.write(bytes(data));
      else if (event === "resized") {
        const size = JSON.parse(data) as { cols: number; rows: number };
        term.resize(size.cols, size.rows);
        scaleToFit();
      } else if (event === "exit") term.write("\r\n[the session ended]\r\n");
      end = pending.indexOf("\n\n");
    }
  }
  disconnect("the session stream ended");
}

function offerReconnect(head: HTMLElement) {
  if (head.querySelector("[data-action=terminal-reconnect]")) return;
  head.insertAdjacentHTML("beforeend", `<button class="btn ghost" data-action="terminal-reconnect">Reconnect</button>`);
}

function lineField(send: (data: string) => void): HTMLFormElement {
  const form = document.createElement("form");
  form.className = "terminal-line";
  form.innerHTML = `<span class="mono" aria-hidden="true">&gt;</span><input name="line" autocomplete="off" aria-label="A line to send to the agent" placeholder="Type a line, Enter sends it"><button class="btn send">Send</button>`;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = form.elements.namedItem("line") as HTMLInputElement;
    send(`${input.value}\r`);
    input.value = "";
  });
  return form;
}

export function handleFleetAction(action: string | undefined, target: HTMLElement): boolean {
  const task = target.closest<HTMLElement>("[data-task]")?.dataset.task ?? "";
  const question = target.closest<HTMLElement>("[data-question]")?.dataset.question;
  if (action === "terminal-reconnect") {
    docked?.close();
    docked = undefined;
    rerender();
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
