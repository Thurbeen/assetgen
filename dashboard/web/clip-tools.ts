import { type Moment, SPEEDS } from "./clip-player.ts";
import { ICONS, type IconKey } from "./icons.ts";
import { esc } from "./labels.ts";

export type ClipActions = {
  play(clip: number): void;
  toggle(): void;
  seek(seconds: number): void;
  step(frames: 1 | -1): void;
  toggleLoop(): void;
  setSpeed(speed: number): void;
};

const SPEED_LABELS: Record<(typeof SPEEDS)[number], [shown: string, said: string]> = {
  1: ["1×", "Full speed"],
  0.5: ["½×", "Half speed"],
  0.25: ["¼×", "Quarter speed"],
};
const STEP_OF_ARROW: Record<string, 1 | -1> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 };

const drawing = (key: IconKey) => `<svg class="ic" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;
const button = (action: string, label: string, key: IconKey, shortcut = "", shows = "") =>
  `<button type="button" data-clip="${action}" aria-label="${label}" title="${label}${shows && ` (${shows})`}"${shortcut && ` aria-keyshortcuts="${shortcut}"`}>${drawing(key)}</button>`;

export function clipTools(names: string[], actions: ClipActions): { element: HTMLElement; show(moment: Moment): void } {
  const element = document.createElement("div");
  element.className = "mv-animations";
  element.innerHTML = `<div class="mv-clips" role="group" aria-label="Animations">${names
    .map((name, index) => `<button type="button" class="chip" data-clip="play" value="${index}">${esc(name)}</button>`)
    .join(
      "",
    )}</div><div class="mv-playback" role="group" aria-label="Playback">${button("toggle", "Play", "play", "Space", "Space")}${button("back", "Previous frame", "previousFrame", ",", ",")}${button("forward", "Next frame", "nextFrame", ".", ".")}</div><div class="mv-moment"><input type="range" min="0" step="any" value="0" aria-label="Moment in the animation"><span class="mv-seconds"></span></div><div class="mv-pace">${button("loop", "Loop", "loop")}<div class="segmented" role="group" aria-label="Speed">${SPEEDS.map((speed) => `<button type="button" data-clip="speed" value="${speed}" aria-label="${SPEED_LABELS[speed][1]}">${SPEED_LABELS[speed][0]}</button>`).join("")}</div></div>`;
  const part = <Kind extends Element = HTMLElement>(selector: string) => element.querySelector(selector) as Kind;
  const bar = part<HTMLInputElement>("input");
  const toggle = part<HTMLButtonElement>("[data-clip=toggle]");

  const run: Record<string, (value: string) => void> = {
    play: (value) => actions.play(Number(value)),
    toggle: actions.toggle,
    back: () => actions.step(-1),
    forward: () => actions.step(1),
    loop: actions.toggleLoop,
    speed: (value) => actions.setSpeed(Number(value)),
  };
  element.addEventListener("click", ({ target }) => {
    const pressed = (target as Element).closest<HTMLButtonElement>("[data-clip]");
    if (pressed) run[pressed.dataset.clip ?? ""]?.(pressed.value);
  });
  bar.addEventListener("input", () => actions.seek(Number(bar.value)));
  bar.addEventListener("keydown", (event) => {
    const step = STEP_OF_ARROW[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    actions.step(step);
  });

  const press = (selector: string, isPressed: (value: string) => boolean) => {
    for (const each of element.querySelectorAll<HTMLButtonElement>(selector))
      each.setAttribute("aria-pressed", String(isPressed(each.value)));
  };

  return {
    element,
    show({ chosen, isPlaying, seconds, duration, loops, speed }) {
      const label = isPlaying ? "Pause" : "Play";
      if (toggle.getAttribute("aria-label") !== label) {
        toggle.setAttribute("aria-label", label);
        toggle.title = `${label} (Space)`;
        toggle.innerHTML = drawing(isPlaying ? "pause" : "play");
      }
      press("[data-clip=play]", (value) => Number(value) === chosen);
      press("[data-clip=loop]", () => loops);
      press("[data-clip=speed]", (value) => Number(value) === speed);
      bar.max = String(duration);
      bar.value = String(seconds);
      bar.setAttribute("aria-valuetext", `${seconds.toFixed(2)} of ${duration.toFixed(2)} seconds`);
      part(".mv-seconds").textContent = `${seconds.toFixed(2)} / ${duration.toFixed(2)} s`;
    },
  };
}
