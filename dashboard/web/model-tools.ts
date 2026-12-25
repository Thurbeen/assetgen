import { ICONS, type IconKey } from "./icons.ts";
import { esc } from "./labels.ts";
import { type Look, type ModelFacts, type Part, type Surface, shownSurface, type Triangles } from "./model-look.ts";

export const MODEL_VIEWS = {
  Front: [0, 0, 1],
  Side: [1, 0, 0],
  Back: [0, 0, -1],
  "Three-quarter": [0.6, 0.35, 1],
} as const;
export type ModelView = keyof typeof MODEL_VIEWS;

export type ToolState = {
  look: Look;
  facts: ModelFacts;
  parts: Part[];
  isMoving: boolean;
  isFull: boolean;
  playing: number | undefined;
};
export type ToolActions = {
  view(name: ModelView): void;
  zoom(step: 1 | -1): void;
  reset(): void;
  toggleMove(): void;
  toggleFull(): void;
  change(look: Partial<Look>): void;
  togglePart(index: number): void;
  play(clip: number): void;
};

const SURFACE_LABEL: Record<Surface, string> = { texture: "Texture", colours: "Colours", plain: "No texture" };
const TRIANGLES_LABEL: Record<Triangles, [short: string, whole: string]> = {
  off: ["Off", "No triangles"],
  over: ["Over", "Triangles over the surface"],
  only: ["Only", "Triangles only"],
};

const ic = (key: IconKey) => `<svg class="ic" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;
const counted = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const pressed = (on: boolean) => `aria-pressed="${on}"`;

export const factsLine = ({ triangles, meshes, materials, texture, bones, clips }: ModelFacts): string =>
  [
    counted(triangles, "triangle"),
    counted(meshes, "mesh", "meshes"),
    counted(materials, "material"),
    texture ? `texture ${texture.width} × ${texture.height}` : "no texture",
    ...(bones ? [counted(bones, "bone")] : []),
    ...(clips.length ? [counted(clips.length, "clip")] : []),
  ].join(" · ");

function surfaceGroup({ look, facts }: ToolState): string {
  const offered: Surface[] = [
    ...(facts.texture ? (["texture"] as const) : []),
    ...(facts.hasColours ? (["colours"] as const) : []),
    "plain",
  ];
  const shown = shownSurface(look, facts);
  const buttons = offered.map(
    (surface) =>
      `<button type="button" data-mv="surface" value="${surface}" ${pressed(surface === shown)}>${SURFACE_LABEL[surface]}</button>`,
  );
  const missing = facts.texture ? "" : `<span class="note">This model has no texture.</span>`;
  return `<div class="mv-surface" role="group" aria-label="Surface">${offered.length > 1 ? `<div class="segmented">${buttons.join("")}</div>` : ""}${missing}</div>`;
}

const trianglesGroup = ({ look }: ToolState) =>
  `<div class="mv-triangles" role="group" aria-label="Triangles"><span class="note">Triangles</span><div class="segmented">${(
    Object.keys(TRIANGLES_LABEL) as Triangles[]
  )
    .map((shown) => {
      const [short, whole] = TRIANGLES_LABEL[shown];
      return `<button type="button" data-mv="triangles" value="${shown}" aria-label="${whole}" ${pressed(look.triangles === shown)}>${short}</button>`;
    })
    .join("")}</div></div>`;

const partRow = ({ name, triangles, hidden }: Part, index: number) =>
  `<label class="mv-part"><input type="checkbox" data-mv="part" value="${index}"${hidden ? "" : " checked"}> <span class="mono">${esc(name)}</span> <span class="count">${triangles.toLocaleString("en-US")}</span></label>`;

function moreFold({ look, facts, parts, playing }: ToolState): string {
  const toggle = (name: "bones" | "backFaces", label: string) =>
    `<button type="button" class="chip" data-mv="${name}" ${pressed(look[name])}>${label}</button>`;
  const clips = facts.clips.map((clip, index) => {
    const isPlaying = playing === index;
    return `<button type="button" class="chip mv-clip" data-mv="clip" value="${index}" ${pressed(isPlaying)}>${isPlaying ? "Pause" : "Play"} ${esc(clip)}</button>`;
  });
  const switches = [
    ...(facts.bones ? [toggle("bones", "Skeleton")] : []),
    ...(facts.hidesBackFaces ? [toggle("backFaces", "Back faces")] : []),
    ...clips,
  ].join("");
  return `<summary aria-label="Parts and more">Parts and more</summary>${switches ? `<div class="mv-switches">${switches}</div>` : ""}<div class="mv-parts" role="group" aria-label="Parts, with their triangles">${parts.map(partRow).join("")}</div>`;
}

const isTouch = matchMedia("(pointer: coarse)");
const hint = () =>
  isTouch.matches
    ? "Drag to turn, pinch to zoom, two fingers to move."
    : "Drag or use the arrow keys to turn, scroll to zoom, right-drag or Shift and an arrow to move.";

const stageButtons = ({ isMoving, isFull }: ToolState) => {
  const button = (action: string, value: string, label: string, key: IconKey, state = "") =>
    `<button type="button" data-mv="${action}" value="${value}" aria-label="${label}" title="${label}" ${state}>${ic(key)}</button>`;
  return [
    button("zoom", "1", "Zoom in", "add"),
    button("zoom", "-1", "Zoom out", "minus"),
    button("move", "", "Move with one finger", "move", pressed(isMoving)),
    button("reset", "", "Reset the view", "reset"),
    button("full", "", isFull ? "Leave full screen" : "Full screen", isFull ? "leaveFullscreen" : "fullscreen"),
  ].join("");
};

const viewButtons = Object.keys(MODEL_VIEWS)
  .map((name) => `<button type="button" class="chip" data-mv="view" value="${name}">${name}</button>`)
  .join("");

export function modelTools(actions: ToolActions) {
  const onStage = document.createElement("div");
  onStage.className = "mv-stage-tools";
  const below = document.createElement("div");
  below.className = "mv-tools";
  below.innerHTML = `<div class="mv-views" role="group" aria-label="Views">${viewButtons}</div><div class="mv-looks"></div><p class="mv-facts mono"></p><details class="fold mv-more"></details><p class="mv-hint note">${hint()}</p>`;
  const looks = below.querySelector(".mv-looks") as HTMLElement;
  const facts = below.querySelector(".mv-facts") as HTMLElement;
  const more = below.querySelector(".mv-more") as HTMLDetailsElement;

  const run: Record<string, (value: string) => void> = {
    view: (value) => actions.view(value as ModelView),
    zoom: (value) => actions.zoom(value === "1" ? 1 : -1),
    reset: () => actions.reset(),
    move: () => actions.toggleMove(),
    full: () => actions.toggleFull(),
    surface: (value) => actions.change({ surface: value as Surface }),
    triangles: (value) => actions.change({ triangles: value as Triangles }),
    bones: () => actions.change({ bones: !shown?.look.bones }),
    backFaces: () => actions.change({ backFaces: !shown?.look.backFaces }),
    part: (value) => actions.togglePart(Number(value)),
    clip: (value) => actions.play(Number(value)),
  };
  let shown: ToolState | undefined;
  const pressedOn = (event: Event) => {
    const control = (event.target as Element).closest<HTMLButtonElement | HTMLInputElement>("[data-mv]");
    if (control) run[control.dataset.mv ?? ""]?.(control.value);
  };
  for (const place of [onStage, below]) place.addEventListener("click", pressedOn);

  const redraw = (place: HTMLElement, html: string) => {
    const focused = place.contains(document.activeElement)
      ? (document.activeElement as HTMLElement & { value?: string })
      : undefined;
    const selector = focused?.dataset.mv
      ? `[data-mv="${focused.dataset.mv}"][value="${CSS.escape(focused.value ?? "")}"]`
      : focused?.localName;
    place.innerHTML = html;
    if (selector) place.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  };

  return {
    onStage,
    below,
    show(state: ToolState) {
      shown = state;
      redraw(onStage, stageButtons(state));
      redraw(looks, `${surfaceGroup(state)}${trianglesGroup(state)}`);
      const scrolled = more.querySelector(".mv-parts")?.scrollTop ?? 0;
      redraw(more, moreFold(state));
      more.querySelector(".mv-parts")?.scrollTo(0, scrolled);
      facts.textContent = factsLine(state.facts);
    },
  };
}
