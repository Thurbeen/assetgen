import { PITCH, stageStrip } from "./labels.ts";

type Step = "fleet" | "harness" | "project" | "done";
type Progress = { step: Step; skipped: Step[] };
type Install = { command: string; docs: string; afterwards: string };
type Fleet =
  | { found: false; install: Install }
  | { found: true; path: string; version: string; doctor: { ok: boolean; problems: string[] }; install: Install };
type Harness = {
  id: string;
  name: string;
  login: string;
  found: boolean;
  path?: string;
  version?: string;
  signedIn?: boolean;
};
type Detection = {
  title: string;
  configFile: string;
  progress: Progress;
  fleet: Fleet;
  harnesses: Harness[];
  project: { profiles: string[]; bulkRoot: string | null };
};
type Created = { id: string; name: string; home: string };

const STEPS: { id: Step; label: string }[] = [
  { id: "fleet", label: "Fleet" },
  { id: "harness", label: "Agent harness" },
  { id: "project", label: "First project" },
  { id: "done", label: "Done" },
];
const SECRET_KEY = "thurcast-fleet-secret";

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const root = document.getElementById("wizard") as HTMLElement;

let detection: Detection | undefined;
let progress: Progress = { step: "fleet", skipped: [] };
let checking = false;
let created: Created | undefined;
let problem: string | undefined;
let form = { name: "", id: "", idEdited: false, profile: "", store: "", bulk: "", bulkEdited: false };

function secret(): string {
  try {
    return sessionStorage.getItem(SECRET_KEY) ?? "";
  } catch {
    return "";
  }
}

const headers = (json: boolean): Record<string, string> => ({
  "X-Thurcast-Fleet": "1",
  ...(json ? { "Content-Type": "application/json" } : {}),
  ...(secret() ? { "X-Thurcast-Secret": secret() } : {}),
});

function toast(message: string, tone = "") {
  const host = document.getElementById("toasts") as HTMLElement;
  const el = document.createElement("div");
  el.className = `toast ${tone}`.trim();
  el.textContent = message;
  host.append(el);
  setTimeout(() => el.remove(), 4000);
}

async function load() {
  checking = true;
  render();
  const answer = await fetch("/api/onboarding", { headers: headers(false) });
  checking = false;
  if (answer.status === 401) {
    detection = undefined;
    return renderLocked();
  }
  if (!answer.ok) {
    problem = `The check failed: ${answer.status}`;
    return render();
  }
  const first = detection === undefined;
  detection = (await answer.json()) as Detection;
  document.title = `Set up ${detection.title}`;
  if (first) {
    progress = detection.progress;
    form.profile = detection.project.profiles.includes("generic") ? "generic" : (detection.project.profiles[0] ?? "");
  }
  render();
}

async function post(path: string, body: unknown) {
  const answer = await fetch(path, { method: "POST", headers: headers(true), body: JSON.stringify(body) });
  const data = (await answer.json().catch(() => ({}))) as { error?: string };
  if (!answer.ok) throw new Error(data.error ?? `refused: ${answer.status}`);
  return data;
}

async function goTo(step: Step, skip = false) {
  const skipped = skip
    ? [...new Set([...progress.skipped, progress.step])]
    : progress.skipped.filter((s) => s !== step);
  progress = { step, skipped };
  problem = undefined;
  render();
  (root.querySelector("h2") as HTMLElement | null)?.focus();
  try {
    await post("/api/onboarding/progress", progress);
  } catch (error) {
    toast(`Progress not saved: ${(error as Error).message}`, "error");
  }
}

const nextOf = (step: Step): Step =>
  STEPS[Math.min(STEPS.findIndex((s) => s.id === step) + 1, STEPS.length - 1)]?.id as Step;

const copyButton = (text: string, label: string) =>
  `<button class="btn" type="button" data-copy="${esc(text)}" aria-label="Copy: ${esc(label)}">Copy</button>`;
const command = (text: string, label: string) =>
  `<div class="wizard-command"><code>${esc(text)}</code>${copyButton(text, label)}</div>`;
const checkAgain = () =>
  `<button class="btn" type="button" data-action="check"${checking ? " disabled" : ""}>${checking ? "Checking…" : "Check again"}</button>`;
const state = (ok: boolean, text: string) =>
  `<span class="wizard-state ${ok ? "is-ok" : "is-missing"}">${esc(text)}</span>`;

function fleetStep(fleet: Fleet): string {
  if (!fleet.found)
    return `<p>${state(false, "Not found")} Fleet is not on the PATH or in the usual install places.</p>
  <p>Install it in a terminal with the official installer, then run <code>${esc(fleet.install.afterwards)}</code>. This app does not download or run it for you.</p>
  ${command(fleet.install.command, "the Fleet install command")}
  <p>Fleet's install instructions, to open in a browser:</p>
  ${command(fleet.install.docs, "the address of Fleet's install instructions")}
  <div class="wizard-actions">${checkAgain()}</div>`;
  const problems = fleet.doctor.problems.length
    ? `<ul class="wizard-problems">${fleet.doctor.problems.map((p) => `<li class="mono">${esc(p)}</li>`).join("")}</ul>`
    : "";
  return `<dl class="settings-facts">
    <dt>Found</dt><dd>${state(true, "Found")} <span class="mono">${esc(fleet.path)}</span></dd>
    <dt>Version</dt><dd>${esc(fleet.version || "unknown")}</dd>
    <dt>fleet doctor</dt><dd>${state(fleet.doctor.ok, fleet.doctor.ok ? "Passed" : "Failed")}</dd>
  </dl>${problems}
  <div class="wizard-actions">${checkAgain()}</div>`;
}

function harnessCard(harness: Harness): string {
  if (!harness.found)
    return `<li class="wizard-card"><h3>${esc(harness.name)}</h3><p>${state(false, "Not found")} <code>${esc(harness.id)}</code> is not on the PATH or in the usual install places.</p></li>`;
  const signIn = harness.signedIn
    ? ""
    : `<p>Sign in with its own login, in a terminal. This app never sees or stores your credentials.</p>${command(harness.login, `the ${harness.name} sign-in command`)}`;
  return `<li class="wizard-card"><h3>${esc(harness.name)}</h3>
    <p>${state(true, "Found")} <span class="mono">${esc(harness.path)}</span> ${esc(harness.version ?? "")}</p>
    <p>${state(harness.signedIn === true, harness.signedIn ? "Signed in" : "Not signed in")}</p>${signIn}</li>`;
}

function harnessStep(harnesses: Harness[]): string {
  return `<p>Agents run through a supported harness. One signed-in harness is enough.</p>
  <ul class="wizard-cards">${harnesses.map(harnessCard).join("")}</ul>
  <div class="wizard-actions">${checkAgain()}</div>`;
}

const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const bulkDefault = (bulkRoot: string | null, id: string) =>
  bulkRoot && id ? `${bulkRoot.replace(/\/+$/, "")}/${id}` : "";

function field(name: string, label: string, value: string, hint: string, extra = "") {
  return `<label class="wizard-field"><span>${esc(label)}</span><input name="${name}" value="${esc(value)}" autocomplete="off" spellcheck="false"${extra}><small class="muted">${hint}</small></label>`;
}

function projectStep(project: Detection["project"]): string {
  const options = project.profiles
    .map((p) => `<option value="${esc(p)}"${p === form.profile ? " selected" : ""}>${esc(p)}</option>`)
    .join("");
  const bulkHint = project.bulkRoot
    ? `Defaults to the configured bulk root plus the id: <span class="mono">${esc(project.bulkRoot)}</span>.`
    : "No bulk root is configured. Leave it empty to keep every output in the synced store.";
  return `<form class="wizard-form" data-form="project">
    ${field("name", "Name", form.name, "Shown in the switcher.", " required")}
    ${field("id", "Id", form.id, "Lower-case letters, digits and dashes. It becomes the URL.", ' required pattern="[a-z0-9][a-z0-9-]*"')}
    <label class="wizard-field"><span>Kind of game asset</span><select name="profile">${options}</select><small class="muted">The style profile its assets are drawn with.</small></label>
    ${field("store", "Synced store folder", form.store, "A new or empty folder, outside any existing store.", ' required placeholder="~/stores/my-project"')}
    ${field("bulk", "Bulk folder", form.bulk, bulkHint)}
    ${problem ? `<p class="wizard-problem" role="alert">${esc(problem)}</p>` : ""}
    <div class="wizard-actions"><button class="btn approve" type="submit">Create project</button></div>
  </form>`;
}

function doneStep(): string {
  if (!created)
    return `<p>No project was created in this session.</p>
    <div class="wizard-actions"><button class="btn" type="button" data-goto="project">Create a project</button><a class="btn ghost" href="/">Open the dashboard</a></div>`;
  return `<p>${state(true, "Ready")} The project <strong>${esc(created.name)}</strong> is set up. GPU rentals stay off; turn them on in Settings when you want them.</p>
  <p>Next step: queue its first batch. Pipeline shows what runs, and Review what waits for you, once it is queued.</p>
  <div class="wizard-actions"><a class="btn approve" href="${esc(created.home)}">Open Pipeline</a></div>`;
}

function stepper(): string {
  return `<ol class="wizard-steps">${STEPS.map((s, i) => {
    const mark = s.id === progress.step ? ' aria-current="step"' : "";
    const note = progress.skipped.includes(s.id) ? ' <small class="muted">skipped</small>' : "";
    return `<li><button type="button" class="wizard-step" data-goto="${s.id}"${mark}><span class="wizard-step-n">${i + 1}</span>${esc(s.label)}${note}</button></li>`;
  }).join("")}</ol>`;
}

function body(d: Detection): string {
  if (progress.step === "fleet") return fleetStep(d.fleet);
  if (progress.step === "harness") return harnessStep(d.harnesses);
  if (progress.step === "project") return projectStep(d.project);
  return doneStep();
}

function render() {
  if (!detection) {
    root.innerHTML = `<div class="wizard-panel"><p class="muted">${checking ? "Checking this machine…" : esc(problem ?? "")}</p></div>`;
    return;
  }
  const label = STEPS.find((s) => s.id === progress.step)?.label ?? "";
  const skip =
    progress.step === "done"
      ? ""
      : `<button class="btn ghost" type="button" data-action="skip">Skip</button><button class="btn" type="button" data-action="next">Continue</button>`;
  root.innerHTML = `<header class="wizard-head"><h2>Set up ${esc(detection.title)}</h2><p class="muted">Each step shows what this machine has. Skip any step and come back from Settings.</p></header>
  ${stepper()}
  <section class="wizard-panel" aria-labelledby="wizard-title"><h2 id="wizard-title" tabindex="-1">${esc(label)}</h2>${body(detection)}
  <div class="wizard-nav">${skip}</div></section>`;
}

function renderLocked() {
  root.innerHTML = `<section class="wizard-panel"><h2>Setup</h2><p>Open this page from the desktop app, or enter the dashboard secret.</p>
  <form class="wizard-form" data-form="secret"><label class="wizard-field"><span>Secret</span><input type="password" name="secret" autocomplete="off" required></label>
  <div class="wizard-actions"><button class="btn approve" type="submit">Use it</button></div></form></section>`;
}

async function createProject(data: FormData) {
  const value = (key: string) => String(data.get(key) ?? "");
  try {
    const answer = (await post("/api/onboarding/project", {
      id: value("id"),
      name: value("name"),
      profile: value("profile"),
      store: value("store"),
      bulk: value("bulk"),
    })) as { id: string; home: string };
    created = { ...answer, name: value("name") };
    await goTo("done");
  } catch (error) {
    problem = (error as Error).message;
    render();
    (root.querySelector(".wizard-problem") as HTMLElement | null)?.focus();
  }
}

root.addEventListener("click", async (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>("[data-copy], [data-action], [data-goto]");
  if (!target) return;
  if (target.dataset.copy !== undefined) {
    try {
      await navigator.clipboard.writeText(target.dataset.copy);
      toast("Copied");
    } catch {
      toast("Copy failed: select the command and copy it by hand", "error");
    }
    return;
  }
  if (target.dataset.goto) return goTo(target.dataset.goto as Step);
  if (target.dataset.action === "check") return load();
  if (target.dataset.action === "skip") return goTo(nextOf(progress.step), true);
  if (target.dataset.action === "next") return goTo(nextOf(progress.step));
});

root.addEventListener("input", (event) => {
  const input = event.target as HTMLInputElement;
  const formEl = input.form;
  if (formEl?.dataset.form !== "project") return;
  const named = (name: string) => formEl.elements.namedItem(name) as HTMLInputElement;
  if (input.name === "name") form.name = input.value;
  if (input.name === "id") form = { ...form, id: input.value, idEdited: true };
  if (input.name === "store") form.store = input.value;
  if (input.name === "bulk") form = { ...form, bulk: input.value, bulkEdited: true };
  if (input.name === "profile") form.profile = input.value;
  if (!form.idEdited) {
    form.id = slug(form.name);
    named("id").value = form.id;
  }
  if (!form.bulkEdited) {
    form.bulk = bulkDefault(detection?.project.bulkRoot ?? null, form.id);
    named("bulk").value = form.bulk;
  }
});

root.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formEl = event.target as HTMLFormElement;
  if (formEl.dataset.form === "project") return createProject(new FormData(formEl));
  if (formEl.dataset.form === "secret") {
    const value = String(new FormData(formEl).get("secret") ?? "");
    try {
      sessionStorage.setItem(SECRET_KEY, value);
    } catch {
      toast("This browser keeps no session storage", "error");
    }
    return load();
  }
});

const intro = document.getElementById("intro") as HTMLElement;
intro.innerHTML = `<h1>${esc(PITCH.title)}</h1><p class="muted">${esc(PITCH.body)}</p>`;
fetch("/api/pipeline")
  .then((res) => (res.ok ? res.json() : undefined))
  .then(
    (found: { pipeline: { stages: Parameters<typeof stageStrip>[0] }; places: Record<string, string> } | undefined) => {
      if (found) intro.insertAdjacentHTML("beforeend", stageStrip(found.pipeline.stages, found.places));
    },
  )
  .catch(() => undefined);
load();
