import { ICONS, type IconKey } from "./icons.ts";
import { esc } from "./labels.ts";
import { type Look, type ModelFacts, type Part, type Surface, shownSurface } from "./model-look.ts";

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

const SURFACES: Record<Surface, { key: string; label: string; shows: string }> = {
  texture: { key: "1", label: "Texture", shows: "The surface with its texture" },
  colours: { key: "2", label: "Colours", shows: "The surface in the flat colours of its materials" },
  plain: { key: "3", label: "No texture", shows: "The bare surface in one grey" },
  mesh: { key: "4", label: "Mesh only", shows: "The lines of the mesh alone, with no surface" },
};
const LINES_KEY = "5";

export function lookOfKey(key: string, look: Look): Partial<Look> | undefined {
  if (key === LINES_KEY) return look.surface === "mesh" ? undefined : { triangleLines: !look.triangleLines };
  const surface = (Object.keys(SURFACES) as Surface[]).find((each) => SURFACES[each].key === key);
  return surface && { surface };
}

const ic = (key: IconKey) => `<svg class="ic" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;
const counted = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const pressed = (on: boolean) => `aria-pressed="${on}"`;

const listed = (n: number, one: string, many = `${one}s`) => (n ? counted(n, one, many) : `No ${many}`);
const metres = (length: number) => length.toLocaleString("en-US", { maximumSignificantDigits: 3 });
const KILOBYTE = 1000;
const MEGABYTE = 1_000_000;
const fileSize = (bytes: number) =>
  bytes < MEGABYTE ? `${(bytes / KILOBYTE).toFixed(1)} kB` : `${(bytes / MEGABYTE).toFixed(1)} MB`;

function texturesFact({ textures, unreadTextures }: ModelFacts): string {
  if (unreadTextures) return `${counted(unreadTextures, "texture")} that cannot be read`;
  const sizes = new Set(textures.map(({ width, height }) => `${width} × ${height}`));
  return [listed(textures.length, "texture"), ...(sizes.size ? [`${[...sizes].join(" and ")} px`] : [])].join(", ");
}

export const factsOf = (facts: ModelFacts): string[] => [
  counted(facts.triangles, "triangle"),
  counted(facts.vertices, "vertex", "vertices"),
  counted(facts.meshes, "mesh", "meshes"),
  listed(facts.materials, "material"),
  texturesFact(facts),
  listed(facts.bones, "bone"),
  listed(facts.clips.length, "animation"),
  `${metres(facts.size.width)} × ${metres(facts.size.height)} × ${metres(facts.size.depth)} m, wide × high × deep`,
  `File of ${fileSize(facts.bytes)}`,
];

function surfaceGroup({ look, facts }: ToolState): string {
  const offered: Surface[] = [
    ...(facts.isTextured ? (["texture"] as const) : []),
    ...(facts.hasColours ? (["colours"] as const) : []),
    "plain",
    "mesh",
  ];
  const shown = shownSurface(look, facts);
  const buttons = offered.map((surface) => {
    const { key, label, shows } = SURFACES[surface];
    return `<button type="button" data-mv="surface" value="${surface}" title="${shows} (${key})" aria-keyshortcuts="${key}" ${pressed(surface === shown)}>${label}</button>`;
  });
  const isMesh = shown === "mesh";
  return `<div class="mv-surface segmented" role="group" aria-label="What to show">${buttons.join("")}</div><button type="button" class="chip" data-mv="triangleLines" title="The lines of the triangles over the surface (${LINES_KEY})" aria-keyshortcuts="${LINES_KEY}" ${pressed(look.triangleLines && !isMesh)}${isMesh ? " disabled" : ""}>Triangle lines</button>`;
}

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
  below.innerHTML = `<div class="mv-views" role="group" aria-label="Views">${viewButtons}</div><div class="mv-looks"></div><ul class="mv-facts" aria-label="What the model holds"></ul><details class="fold mv-more"></details><p class="mv-hint note">${hint()}</p>`;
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
    triangleLines: () => actions.change({ triangleLines: !shown?.look.triangleLines }),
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
      redraw(looks, surfaceGroup(state));
      const scrolled = more.querySelector(".mv-parts")?.scrollTop ?? 0;
      redraw(more, moreFold(state));
      more.querySelector(".mv-parts")?.scrollTo(0, scrolled);
      facts.innerHTML = factsOf(state.facts)
        .map((fact) => `<li>${fact}</li>`)
        .join("");
    },
  };
}
