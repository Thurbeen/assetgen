import { controlled } from "./ask.ts";
import { dayFormat } from "./asset-steps.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { changedSettings, type Edits, fieldsOf, settingFields, type StepSettings } from "./regenerate-fields.ts";
import { mayRent, type Plan, planView, rents } from "./regenerate-plan.ts";

type Mode = "agent" | "new-seed" | "settings";
type Subject = { assets: string[]; version?: string };
type Draft = Subject & { comment: string; mode: Mode; from: string; edits: Edits };
type Request = { id: string; assets: string[]; comment: string; asked_at: string; state: string };
type Queued = { title: string; state: string; warning?: string };
type Answer = { assets?: { asset: string; version: number }[]; batches?: Queued[]; error?: string };
type RunPlan = {
  batches: number;
  stages: { assets: string[] }[];
  rental: { projected: number } | null;
  refused: string | null;
};
type Outcome = { said: string; tone?: string; opens?: "activity" };

const HEADING = "regenerate-heading";
const SETTLES_MS = 300;
const LONG_MESSAGE_MS = 15_000;
const FOLLOWS_EVERY_MS = 3000;
const LOST_ANSWER =
  "The dashboard gave no answer. It may have been recorded: look at the asset and at Activity before you try again.";

const MODES: Record<Mode, { label: string; says: string }> = {
  agent: {
    label: "Ask my agent to work out the changes",
    says: "Kept as a request. Your agent reads it, changes the settings it needs and starts the new version. Nothing runs until then.",
  },
  "new-seed": {
    label: "Same settings, another seed",
    says: "No judgement is needed. It runs directly, or waits on hold when it rents a GPU.",
  },
  settings: {
    label: "I change the settings myself",
    says: "Opens the recorded settings of each step that can run again. The new version takes only what you changed.",
  },
};

let base = "";
let notify: (message: string, tone?: string, action?: ToastAction, lastsMs?: number) => void = () => {};
let render: () => void = () => {};
let refresh: () => void = () => {};
let openActivity: () => void = () => {};
let shownAsset: () => string | null = () => null;
let draft: Draft | undefined;
let requests: Request[] = [];
const ticked = new Set<string>();

type ToastAction = { label: string; run: () => void };

export function initRegenerate(options: {
  base: string;
  toast: typeof notify;
  render: () => void;
  refresh: () => void;
  openActivity: () => void;
  shownAsset: () => string | null;
}) {
  ({ base, toast: notify, render, refresh, openActivity, shownAsset } = options);
}

const listed = (assets: string[]) => new Intl.ListFormat("en-GB").format(assets);
const isTheSame = (one: string[], other: string[]) => one.join("\n") === other.join("\n");

function draftFor({ assets, version }: Subject): Draft {
  const isKept = draft && isTheSame(draft.assets, assets);
  const started: Draft = isKept && draft ? draft : { assets, version, comment: "", mode: "agent", from: "", edits: {} };
  draft = started.version === version ? started : { ...started, version, from: "", edits: {} };
  return draft;
}

const planPath = ({ assets, version, from }: Draft, changes: Record<string, string>) =>
  `${base}/api/regenerate/plan?${new URLSearchParams({
    assets: assets.join(","),
    ...(version ? { version } : {}),
    ...(from ? { from } : {}),
    ...changes,
  })}`;

async function readPlan(path: string): Promise<Plan> {
  const res = await fetch(path);
  const answer = (await res.json().catch(() => ({}))) as Plan & { error?: string };
  if (!res.ok) throw new Error(answer.error ?? `the plan could not be read: ${res.status}`);
  return answer;
}

function startOptions({ assets }: Plan, from: string): string {
  const [first, ...others] = assets;
  const shared = (first?.steps ?? []).filter(({ step }) =>
    others.every(({ steps }) => steps.some((each) => each.step === step)),
  );
  const later = shared.filter(({ step }) => step !== first?.steps[0]?.step);
  return [{ step: "", label: "the first step" }, ...later]
    .map(({ step, label }) => `<option value="${esc(step)}"${step === from ? " selected" : ""}>${esc(label)}</option>`)
    .join("");
}

const modeField = (mode: Mode, chosen: Mode) =>
  `<label class="regenerate-mode"><input type="radio" name="mode" value="${mode}"${mode === chosen ? " checked" : ""}><span>${MODES[mode].label}<small>${MODES[mode].says}</small></span></label>`;

function sheetForm({ assets, version, comment, mode }: Draft): string {
  const heading = assets.length === 1 ? `Regenerate ${esc(assets[0])}` : `Regenerate ${assets.length} assets`;
  const start = version ? `From Version ${esc(version)}.` : "Each from its newest version.";
  const stays = assets.length === 1 ? "The old version stays." : `The old versions stay. ${esc(listed(assets))}.`;
  return `<form method="dialog" novalidate>
    <h3 id="${HEADING}">${heading}</h3><p class="note">${start} ${stays}</p>
    <label>What is wrong?<textarea name="comment" rows="3" required autofocus>${esc(comment)}</textarea></label>
    <fieldset class="regenerate-modes"><legend class="sr-only">What to do about it</legend>${(Object.keys(MODES) as Mode[]).map((each) => modeField(each, mode)).join("")}</fieldset>
    <div class="regenerate-settings" hidden></div>
    <label>Start from<select name="from"><option value="">the first step</option></select></label>
    <div class="regenerate-plan" aria-live="polite" aria-busy="true"><p class="note">Reading the plan…</p></div>
    <p class="note">Nothing is approved: every result waits for its review.</p>
    <p class="regenerate-why" role="alert"></p>
    <div class="fleet-dialog-actions"><button class="btn ghost" type="button" value="cancel">Cancel</button><button class="btn approve" value="ok">Record the request</button></div>
  </form>`;
}

function confirmLabel(mode: Mode, plan: Plan | undefined): string {
  if (mode === "agent") return "Record the request";
  if (plan && rents(plan)) return "Queue on hold";
  return plan && mayRent(plan) ? "Queue it" : "Regenerate now";
}

class Sheet {
  readonly #draft: Draft;
  readonly #el = document.createElement("dialog");
  #recorded: Plan | undefined;
  #plan: Plan | undefined;
  #turn = 0;
  #settling: number | undefined;
  #isSending = false;

  constructor(asked: Draft) {
    this.#draft = asked;
    this.#el.className = "fleet-dialog regenerate";
    this.#el.setAttribute("aria-labelledby", HEADING);
    this.#el.innerHTML = sheetForm(asked);
    this.#el.addEventListener("close", () => {
      this.#turn += 1;
      clearTimeout(this.#settling);
      this.#el.remove();
    });
    this.#part("button[value=cancel]").addEventListener("click", () => this.#el.close());
    this.#el.addEventListener("input", ({ target }) => this.#typed(target as HTMLElement));
    this.#el.addEventListener("change", ({ target }) => this.#chosen(target as HTMLElement));
    this.#el.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#send();
    });
    document.body.append(this.#el);
    this.#el.showModal();
    void this.#readAgain();
  }

  #part<Part extends HTMLElement = HTMLElement>(selector: string): Part {
    return this.#el.querySelector(selector) as Part;
  }

  #typed(field: HTMLElement) {
    if (field instanceof HTMLTextAreaElement && field.name === "comment") {
      this.#draft.comment = field.value;
      if (field.value.trim()) this.#say("");
      return;
    }
    const { setting } = field.dataset;
    if (!setting) return;
    this.#draft.edits[setting] = (field as HTMLInputElement | HTMLTextAreaElement).value;
    this.#turn += 1;
    this.#wait();
    clearTimeout(this.#settling);
    this.#settling = window.setTimeout(() => void this.#readChanges(), SETTLES_MS);
  }

  #chosen(field: HTMLElement) {
    if (field instanceof HTMLInputElement && field.name === "mode") {
      this.#draft.mode = field.value as Mode;
      this.#drawSettings();
      void this.#readChanges();
    } else if (field instanceof HTMLSelectElement && field.name === "from") {
      this.#draft.from = field.value;
      void this.#readAgain();
    }
  }

  #say(why: string) {
    const place = this.#part(".regenerate-why");
    place.textContent = why;
    if (why) place.scrollIntoView({ block: "nearest" });
  }

  #wait() {
    this.#plan = undefined;
    this.#part(".regenerate-plan").setAttribute("aria-busy", "true");
    this.#drawConfirm();
  }

  #drawConfirm() {
    const button = this.#part<HTMLButtonElement>("button[value=ok]");
    button.textContent = confirmLabel(this.#draft.mode, this.#plan);
    button.disabled = this.#isSending || (this.#draft.mode !== "agent" && !this.#plan);
  }

  #drawSettings() {
    const place = this.#part(".regenerate-settings");
    place.hidden = this.#draft.mode !== "settings";
    place.innerHTML = this.#recorded ? settingFields(fieldsOf(this.#recorded.assets), this.#draft.edits) : "";
  }

  #draw(plan: Plan | undefined, why = "") {
    this.#plan = plan;
    const place = this.#part(".regenerate-plan");
    place.innerHTML = plan ? planView(plan, this.#draft.mode === "agent" ? "asked" : "queued") : "";
    place.setAttribute("aria-busy", "false");
    this.#say(why);
    this.#drawConfirm();
  }

  #changes(): { settings: StepSettings; problem?: string } {
    if (this.#draft.mode !== "settings" || !this.#recorded) return { settings: {} };
    return changedSettings(fieldsOf(this.#recorded.assets), this.#draft.edits);
  }

  async #read(changes: Record<string, string>): Promise<Plan | undefined> {
    const turn = ++this.#turn;
    this.#wait();
    try {
      const plan = await readPlan(planPath(this.#draft, changes));
      return turn === this.#turn ? plan : undefined;
    } catch (error) {
      if (turn === this.#turn) this.#draw(undefined, (error as Error).message);
      return undefined;
    }
  }

  async #readAgain() {
    this.#recorded = undefined;
    const plan = await this.#read({});
    if (!plan) return;
    this.#recorded = plan;
    this.#part("select[name=from]").innerHTML = startOptions(plan, this.#draft.from);
    this.#drawSettings();
    await this.#readChanges();
  }

  async #readChanges() {
    if (!this.#recorded) return this.#readAgain();
    const { settings, problem } = this.#changes();
    if (problem) {
      this.#turn += 1;
      return this.#draw(undefined, problem);
    }
    const isAsRecorded = this.#draft.mode !== "new-seed" && Object.keys(settings).length === 0;
    if (isAsRecorded) {
      this.#turn += 1;
      return this.#draw(this.#recorded);
    }
    const plan = await this.#read(
      this.#draft.mode === "new-seed" ? { new_seed: "true" } : { settings: JSON.stringify(settings) },
    );
    if (plan) this.#draw(plan);
  }

  async #send() {
    const { assets, version, from, mode } = this.#draft;
    const comment = this.#draft.comment.trim();
    if (this.#isSending || (mode !== "agent" && !this.#plan)) return;
    if (!comment) {
      this.#say("Say what is wrong first.");
      return this.#part("[name=comment]").focus();
    }
    const { settings } = this.#changes();
    if (mode === "settings" && Object.keys(settings).length === 0)
      return this.#say("Change at least one setting first.");
    const mayStart = this.#plan !== undefined && !mayRent(this.#plan);
    this.#isSending = true;
    this.#drawConfirm();
    const answered = await post<Answer>("/api/regenerate", {
      mode,
      assets,
      comment,
      ...(version ? { version: Number(version) } : {}),
      ...(from ? { from } : {}),
      ...(mode === "settings" ? { settings } : {}),
    });
    this.#isSending = false;
    if ("refused" in answered) {
      this.#drawConfirm();
      if (!this.#el.isConnected) notify(answered.refused, "error");
      return this.#say(answered.refused);
    }
    if (draft === this.#draft) draft = undefined;
    for (const asset of assets) ticked.delete(asset);
    this.#el.close();
    const { said, tone, opens } =
      mode === "agent" ? recordedText(assets, comment) : await queuedText(answered.answer, mayStart);
    notify(
      said,
      tone ?? "",
      opens === "activity" ? { label: "Open Activity", run: openActivity } : undefined,
      LONG_MESSAGE_MS,
    );
    await loadRequests().catch(() => undefined);
    render();
    refresh();
  }
}

async function post<Body>(path: string, body: unknown): Promise<{ answer: Body } | { refused: string }> {
  const res = await controlled(`${base}${path}`, { body }).catch(() => undefined);
  if (!res) return { refused: LOST_ANSWER };
  const answer = (await res.json().catch(() => ({}))) as Body & { error?: string };
  return res.ok ? { answer } : { refused: answer.error ?? `refused: ${res.status}` };
}

const recordedText = (assets: string[], comment: string): Outcome => ({
  said: `Request recorded for ${listed(assets)}: “${comment}”. Nothing runs. It is on the page of ${assets.length === 1 ? "the asset" : "each asset"} until your agent answers it.`,
});

async function whyNotStarted(assets: string[], batches: number): Promise<string | undefined> {
  const read = await post<RunPlan>("/api/runs/start", { dry_run: true });
  if ("refused" in read) return read.refused;
  const { refused, rental, stages, batches: ready } = read.answer;
  if (refused) return refused;
  if ((rental?.projected ?? 0) > 0) return "the next run would rent a GPU, so start it yourself";
  const startsOnlyThese = ready === batches && stages.every((stage) => stage.assets.every((id) => assets.includes(id)));
  if (!startsOnlyThese) return "the next run would start other work too, so start it yourself";
  const started = await post("/api/runs/start", {});
  return "refused" in started ? started.refused : undefined;
}

const followed = new Map<string, { version: number; read: string }>();
let following: number | undefined;

async function followTheShownAsset() {
  const asset = shownAsset();
  const awaited = asset === null ? undefined : followed.get(asset);
  if (asset === null || !awaited || document.hidden) return;
  const res = await fetch(`${base}/api/asset-steps?asset=${encodeURIComponent(asset)}`);
  if (!res.ok) return;
  const read = await res.text();
  const { versions } = JSON.parse(read) as { versions: { version: number }[] };
  if (!versions.some(({ version }) => version >= awaited.version)) return;
  if (read !== awaited.read) {
    followed.set(asset, { ...awaited, read });
    return refresh();
  }
  followed.delete(asset);
  if (followed.size) return;
  clearInterval(following);
  following = undefined;
}

function follow(assets: { asset: string; version: number }[]) {
  for (const { asset, version } of assets) followed.set(asset, { version, read: "" });
  following ??= window.setInterval(() => void followTheShownAsset().catch(() => undefined), FOLLOWS_EVERY_MS);
}

async function queuedText({ assets = [], batches = [] }: Answer, mayStart: boolean): Promise<Outcome> {
  const versions = listed(assets.map(({ asset, version }) => `Version ${version} of ${asset}`));
  const warnings = batches.flatMap(({ warning }) => (warning ? [` ${warning}.`] : [])).join("");
  const held = batches.filter(({ state }) => state === "on hold");
  if (held.length) {
    const others = batches.length > held.length ? " The rest is queued and starts with your next run." : "";
    return {
      said: `${versions}: on hold as “${held[0]?.title}”. Nothing is rented until you release it on Activity and start a run.${others}${warnings}`,
      opens: "activity",
    };
  }
  const why = mayStart
    ? await whyNotStarted(
        assets.map(({ asset }) => asset),
        batches.length,
      )
    : "a step may rent a GPU, so start the run yourself";
  if (!why) follow(assets);
  return why
    ? { said: `${versions}: queued, not started: ${why}.${warnings}`, opens: "activity" }
    : {
        said: `${versions}: running. Each new version joins the versions of its asset with its first result.${warnings}`,
      };
}

export async function loadRequests(): Promise<boolean> {
  const res = await fetch(`${base}/api/regenerate/requests`);
  if (!res.ok) return false;
  const found = ((await res.json()) as { requests: Request[] }).requests.filter(({ state }) => state === "open");
  if (JSON.stringify(found) === JSON.stringify(requests)) return false;
  requests = found;
  return true;
}

export function openRequests(asset: string): string {
  const lines = requests
    .filter(({ assets }) => assets.includes(asset))
    .map(({ id, assets, comment, asked_at }) => {
      const others = assets.filter((each) => each !== asset);
      const also = others.length ? ` Also for ${esc(listed(others))}.` : "";
      return `<p><span>You asked on ${dayFormat.format(new Date(asked_at))}: “${esc(comment)}”. Waiting for your agent.${also}</span> <button type="button" class="btn ghost" data-action="regenerate-withdraw" data-key="${esc(id)}">Withdraw</button></p>`;
    });
  return lines.length ? `<div class="asset-requests note">${lines.join("")}</div>` : "";
}

export const regenerateControl = (asset: string, version: number, isTheMainAction: boolean) =>
  `<button type="button" class="btn ${isTheMainAction ? "approve" : "ghost"} regenerate-open" data-action="regenerate" data-asset="${esc(asset)}" data-version="${version}" aria-label="Regenerate…" title="Make a new version from what is wrong with this one"><svg class="ic" aria-hidden="true"><use href="#${ICONS.reset}"/></svg><span class="wide-only">Regenerate…</span></button>`;

export const tickBox = (asset: string) =>
  `<label class="asset-tick"><input type="checkbox" id="tick-${esc(asset)}" data-action="regenerate-tick" data-asset="${esc(asset)}" aria-label="Tick ${esc(asset)}"${ticked.has(asset) ? " checked" : ""}></label>`;

export function tickedBar(shown: string[]): string {
  const assets = shown.filter((asset) => ticked.has(asset));
  if (!assets.length) return "";
  return `<div class="ticked-bar"><b role="status">${assets.length} ${assets.length === 1 ? "asset" : "assets"} ticked</b><button type="button" class="btn ghost" data-action="regenerate-untick">Clear</button><button type="button" class="btn ghost" data-action="regenerate-ticked" data-assets="${esc(assets.join(","))}">Regenerate…</button></div>`;
}

async function withdraw(id: string) {
  const answered = await post("/api/regenerate/dismiss", { id });
  if ("refused" in answered) notify(answered.refused, "error");
  else notify("Request withdrawn. Nothing ran.");
  await loadRequests().catch(() => undefined);
  render();
}

export function handleRegenerateAction(action: string | undefined, target: HTMLElement): boolean {
  if (!action?.startsWith("regenerate")) return false;
  const { asset = "", version, assets = "", key = "" } = target.closest<HTMLElement>("[data-action]")?.dataset ?? {};
  if (action === "regenerate") new Sheet(draftFor({ assets: [asset], ...(version ? { version } : {}) }));
  else if (action === "regenerate-ticked") new Sheet(draftFor({ assets: assets.split(",") }));
  else if (action === "regenerate-withdraw") void withdraw(key);
  else if (action === "regenerate-tick") {
    if (!ticked.delete(asset)) ticked.add(asset);
    render();
  } else if (action === "regenerate-untick") {
    ticked.clear();
    render();
  } else return false;
  return true;
}
