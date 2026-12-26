import { post } from "./requests.ts";

const SECRET_KEY = "thurcast-fleet-secret";
const LEGACY_SECRET_KEY = "assetsmith-fleet-secret";
const SECRET_KEYS = [SECRET_KEY, LEGACY_SECRET_KEY];

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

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

export function keepsSecret(): boolean {
  try {
    return SECRET_KEYS.some((key) => localStorage.getItem(key));
  } catch {
    return false;
  }
}

export function forgetSecret() {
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
    const res = await post(url, {
      method: init.method ?? "POST",
      headers: headers(typeOf(init.body)),
      body: init.body === undefined || init.body instanceof Blob ? init.body : JSON.stringify(init.body),
    });
    if (res.status !== 401) return res;
    dropRefused(given);
    if (!(await askSecret(given !== ""))) return res;
  }
}
