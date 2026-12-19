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
type Template = { name: string; budget: string; variables: string[]; tasks: Limits[] };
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
type TerminalDialog = HTMLDialogElement & { terminal?: XTerm };
type WatchedTask = { name: string; agentState: string };

const SECRET_KEY = "assetsmith-fleet-secret";
const LEGACY_SECRET_KEY = "assetgen-fleet-secret";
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

export function initFleetControl(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  refresh: () => void;
}) {
  base = options.base;
  notify = options.toast;
  refresh = options.refresh;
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
    "X-Assetsmith-Fleet": "1",
    ...(json ? { "Content-Type": "application/json" } : {}),
    ...(given ? { "X-Assetsmith-Secret": given } : {}),
  };
}

function dialog(html: string, className = ""): TerminalDialog {
  const el: TerminalDialog = document.createElement("dialog");
  el.className = `fleet-dialog ${className}`.trim();
  el.innerHTML = `<form method="dialog">${html}</form>`;
  el.addEventListener("close", () => el.remove());
  document.body.append(el);
  el.showModal();
  return el;
}

export function choose(html: string, confirm: string): Promise<HTMLFormElement | undefined> {
  return new Promise((resolve) => {
    const el = dialog(
      `${html}<div class="fleet-dialog-actions"><button class="btn ghost" value="cancel">Cancel</button><button class="btn approve" value="ok">${esc(confirm)}</button></div>`,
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
  const res = await call(path, { body });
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

const canType = (control: FleetControl) => control.typing === "config" || (control.typing === "app" && secret() !== "");

export function taskControls(control: FleetControl | undefined, task: { name: string; questions: { id: string }[] }) {
  if (!control) return "";
  const name = esc(task.name);
  const buttons = [
    ...(control.orchestration
      ? [
          ...task.questions.map(
            (q) =>
              `<button class="btn ghost" data-action="fleet-answer" data-task="${name}" data-question="${esc(q.id)}">Answer ${esc(q.id)}</button>`,
          ),
          `<button class="btn ghost" data-action="fleet-send" data-task="${name}">Message</button>`,
          `<button class="btn ghost" data-action="fleet-pause" data-task="${name}">Pause</button>`,
          `<button class="btn ghost" data-action="fleet-wake" data-task="${name}">Wake</button>`,
        ]
      : []),
    ...(control.terminal
      ? [
          `<button class="btn ghost" data-action="fleet-terminal" data-task="${name}">Terminal${canType(control) ? "" : " (read-only)"}</button>`,
        ]
      : []),
  ];
  return buttons.length ? `<div class="fleet-controls">${buttons.join("")}</div>` : "";
}

export const startControl = (control: FleetControl | undefined) =>
  control?.orchestration ? `<button class="btn" data-action="fleet-start">Start a step's agents</button>` : "";

async function message(task: string, question?: string) {
  const form = await choose(
    `<h3>${question ? `Answer ${esc(question)}` : "Message"} for ${esc(task)}</h3><p>It goes to the Task's inbox and wakes a paused session, which spends tokens.</p><label>Text <textarea name="text" rows="5" required></textarea></label>`,
    question ? "Send the answer" : "Send",
  );
  const text = (form?.elements.namedItem("text") as HTMLTextAreaElement | null)?.value ?? "";
  if (text.trim()) await post("send", { task, text, ...(question ? { answers: question } : {}) }, "Sent to Fleet");
}

async function wake(task: string) {
  if (await choose(`<h3>Wake ${esc(task)}?</h3><p>The session runs again and spends tokens.</p>`, "Wake it"))
    await post("wake", { task }, "Woken");
}

async function start() {
  const res = await call("templates", { method: "GET" });
  if (!res.ok) return notify(`No templates: ${res.status}`, "error");
  const { templates } = (await res.json()) as { templates: Template[] };
  if (!templates.length) return notify("The config names no template", "error");
  const form = await choose(
    `<h3>Start a step's agents</h3><label>Template <select name="template">${templates
      .map((t) => `<option>${esc(t.name)}</option>`)
      .join("")}</select></label>${templates
      .map(
        (t, i) =>
          `<fieldset data-template="${i}"><legend>${esc(t.name)}</legend>${t.variables
            .map((v, j) => `<label>${esc(v)} <input name="var-${i}-${j}"></label>`)
            .join("")}${limitsTable(t.tasks)}<p>Budget: ${esc(t.budget || "none given")}</p></fieldset>`,
      )
      .join(
        "",
      )}<p>${esc(NO_CEILING)}</p><p>Step 1 creates the Tasks undispatched: nothing runs until you confirm again.</p>`,
    "Create undispatched",
  );
  if (!form) return;
  const index = (form.elements.namedItem("template") as HTMLSelectElement).selectedIndex;
  const template = templates[index];
  const variables = Object.fromEntries(
    template.variables.map((v, j) => [v, (form.elements.namedItem(`var-${index}-${j}`) as HTMLInputElement).value]),
  );
  const started = (await post("start", { template: template.name, variables }, "Created, not dispatched")) as
    | Started
    | undefined;
  if (!started) return;
  const go = await choose(
    `<h3>Dispatch these Tasks?</h3>${limitsTable(started.tasks)}<p>Budget: ${esc(started.budget || "none given")}</p><p>${esc(NO_CEILING)}</p><p>Cancel deletes them; nothing ran.</p>`,
    "Dispatch",
  );
  if (go) await post("dispatch", { id: started.id }, "Dispatched");
  else await post("cancel", { id: started.id }, "Cancelled and deleted");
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

async function terminal(task: string) {
  const el = dialog(
    `<h3>${esc(task)} <span class="faint terminal-mode">read-only</span></h3><div class="terminal-banner" role="status" hidden></div><div class="fleet-terminal"></div><div class="fleet-dialog-actions"><span class="terminal-status faint"></span><button class="btn" value="close">Close</button></div>`,
    "terminal-dialog",
  );
  const holder = el.querySelector<HTMLElement>(".fleet-terminal") as HTMLElement;
  const banner = el.querySelector<HTMLElement>(".terminal-banner") as HTMLElement;
  const status = el.querySelector<HTMLElement>(".terminal-status") as HTMLElement;
  const mode = el.querySelector<HTMLElement>(".terminal-mode") as HTMLElement;
  const closeButton = el.querySelector<HTMLButtonElement>("button[value=close]") as HTMLButtonElement;
  const abort = new AbortController();
  const watcher = (tasks: WatchedTask[]) => {
    banner.hidden = !waitsOnYou(tasks, task);
    banner.textContent = banner.hidden ? "" : attentionText(task);
  };
  watchers.add(watcher);
  watcher(watched);
  el.addEventListener("close", () => {
    abort.abort();
    watchers.delete(watcher);
  });
  const [{ Terminal }, { FitAddon }, { WebglAddon }] = (await Promise.all([
    import(`${location.origin}/xterm.mjs`),
    import(`${location.origin}/xterm-addon-fit.mjs`),
    import(`${location.origin}/xterm-addon-webgl.mjs`),
  ])) as [
    { Terminal: new (options: object) => XTerm },
    { FitAddon: new () => Fitter },
    { WebglAddon: new () => { onContextLoss(listener: () => void): void; dispose(): void } },
  ];
  if (!el.open) return;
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
  el.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !event.shiftKey && typing && focused()) event.preventDefault();
    },
    true,
  );
  el.addEventListener("cancel", (event) => {
    if (typing && focused()) event.preventDefault();
  });
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    if (event.key === "Escape" && event.shiftKey) {
      event.preventDefault();
      term.blur();
      closeButton.focus();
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
    term.options.disableStdin = true;
    term.options.cursorBlink = false;
    status.textContent = `Typing stopped: ${reason} · reopen the terminal`;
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
      if (!el.open) return false;
    }
  };
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    while (el.open && !stopped && (buffer || resizeWanted)) {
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
  term.onData((data) => {
    if (!typing) return;
    if (buffer.length + data.length > MAX_BUFFER_CHARS) {
      if (!paused) notify("Typing paused: the session is not keeping up", "error");
      paused = true;
      return;
    }
    buffer += data;
    schedule();
  });
  let posted = `${term.cols}x${term.rows}`;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const observer = new ResizeObserver(() => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      const size = fitter.proposeDimensions();
      if (!size || !session || `${size.cols}x${size.rows}` === posted) return;
      fitter.fit();
      posted = `${size.cols}x${size.rows}`;
      resizeWanted = { rows: size.rows, cols: size.cols };
      schedule();
    }, RESIZE_DEBOUNCE_MS);
  });
  observer.observe(holder);
  el.addEventListener("close", () => {
    clearTimeout(debounce);
    observer.disconnect();
    term.dispose();
  });
  const open = () =>
    fetch(`${base}/api/fleet/terminal?task=${encodeURIComponent(task)}&cols=${term.cols}&rows=${term.rows}`, {
      headers: headers(false),
      signal: abort.signal,
    });
  let res = await open().catch(() => undefined);
  if (res?.status === 401 && (await askSecret())) res = await open().catch(() => undefined);
  if (!res?.ok || !res.body) {
    term.write(`Could not open the session: ${res ? res.status : "no answer"}\r\n`);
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
        const ready = JSON.parse(data) as { id: string; typing: boolean };
        session = ready.id;
        typing = ready.typing;
        term.options.disableStdin = !typing;
        term.options.cursorBlink = typing;
        mode.hidden = typing;
        if (typing) term.focus();
        showStatus();
      } else if (event === "snapshot") writeSnapshot(term, data);
      else if (event === "output") term.write(bytes(data));
      else if (event === "resized") {
        const size = JSON.parse(data) as { cols: number; rows: number };
        term.resize(size.cols, size.rows);
      } else if (event === "exit") term.write("\r\n[the session ended]\r\n");
      end = pending.indexOf("\n\n");
    }
  }
}

export function handleFleetAction(action: string | undefined, target: HTMLElement): boolean {
  const task = target.closest<HTMLElement>("[data-task]")?.dataset.task ?? "";
  if (action === "fleet-answer") void message(task, target.closest<HTMLElement>("[data-question]")?.dataset.question);
  else if (action === "fleet-send") void message(task);
  else if (action === "fleet-pause") void post("pause", { task }, "Paused");
  else if (action === "fleet-wake") void wake(task);
  else if (action === "fleet-start") void start();
  else if (action === "fleet-terminal") void terminal(task);
  else return false;
  return true;
}
