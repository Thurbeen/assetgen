import { directionInForce, isDirectionKnown } from "./idea-direction.ts";
import { ideaLibrary, ideas, redraw } from "./idea-library.ts";

let base = "";
let navigate: (path: string) => void = () => {};
let hasStarted = false;

const skippedKey = () => `thurcast-start-skipped:${base}/ideas`;

export function initIdeaStart(options: { base: string; navigate: (path: string) => void }) {
  ({ base, navigate } = options);
}

const marked = (mark: string, title: string, about: string) =>
  `<span class="start-mark mono" aria-hidden="true">${mark}</span><span><b>${title}</b><small>${about}</small></span>`;

function steps(): string {
  const ready = ideas().filter(({ state }) => state === "ready").length;
  const direction = directionInForce();
  const all = [
    {
      tab: "",
      title: "Add ideas",
      about: ready ? `${ready} ready` : ideas().length ? "Mark the good ones ready" : "Drop images and GIFs, or write",
      isDone: ready > 0,
    },
    {
      tab: "?tab=direction",
      title: "Confirm the direction",
      about: direction ? `v${direction.version} confirmed` : "Drawn from what is ready",
      isDone: direction !== undefined,
    },
    { tab: "?tab=assets", title: "Create the first assets", about: "Review the proposed list", isDone: false },
  ];
  const now = all.findIndex(({ isDone }) => !isDone);
  const items = all.map(
    ({ tab, title, about, isDone }, at) =>
      `<li><a data-nav href="${base}/ideas${tab}" class="${isDone ? "is-done" : ""}"${at === now ? ` aria-current="step"` : ""}>${marked(isDone ? "✓" : `${at + 1}`, title, about)}${isDone ? `<span class="sr-only">done</span>` : ""}</a></li>`,
  );
  return `<nav class="start-steps" aria-label="Starting this project"><ol>${items.join("")}</ol><button type="button" class="btn ghost" data-action="start-skip">Skip for now</button></nav>`;
}

const queued = () =>
  `<nav class="start-steps" aria-label="Starting this project"><ol><li><a data-nav href="${base}/pipeline" class="is-done">${marked("✓", "The first previews are queued", "Start the run on Pipeline, then pick a design for each in Review.")}</a></li></ol><button type="button" class="btn ghost" data-action="start-hide">Hide</button></nav>`;

export function startSteps(): string {
  if (ideaLibrary()?.has_assets) return hasStarted ? queued() : "";
  hasStarted = isDirectionKnown() && localStorage.getItem(skippedKey()) === null;
  return hasStarted ? steps() : "";
}

export function handleStartAction(action: string | undefined): boolean {
  if (action === "start-skip") {
    localStorage.setItem(skippedKey(), "yes");
    navigate(`${base}/pipeline`);
    return true;
  }
  if (action !== "start-hide") return false;
  hasStarted = false;
  redraw();
  document.querySelector<HTMLElement>('.idea-tabs [aria-current="page"]')?.focus({ preventScroll: true });
  return true;
}
