import type * as Three from "three";
import type { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { type ClipPlayer, clipPlayer, type HeldClip, indexOfClip, nameOfClip } from "./clip-player.ts";
import { clipTools } from "./clip-tools.ts";
import { dressModel, type Look, readModel } from "./model-look.ts";
import { lookOfKey, MODEL_VIEWS, type ModelView, modelTools } from "./model-tools.ts";
import { isTyping } from "./typing.ts";

type Modules = [typeof Three, { GLTFLoader: typeof GLTFLoader }, { OrbitControls: typeof OrbitControls }];

type Pose = { from: Three.Vector3; aim: Three.Vector3; isHeld: boolean };
type Viewer = {
  url: string;
  label: string;
  root: HTMLElement;
  window: HTMLDialogElement;
  isLoaded(): boolean;
  rename(says: string, version: string | undefined): void;
  pose(): Pose | undefined;
  take(pose: Pose): void;
  pace(): void;
  refresh(): void;
  clip(): HeldClip | undefined;
  lengthOf(clip: HeldClip): number | undefined;
  playWith(act: (player: ClipPlayer) => void): void;
  follow(clip: HeldClip): void;
  showMoment(): void;
  close(): void;
};

const TURN_SPEED = 1.2;
const FIELD_OF_VIEW = 32;
const FRAMING_MARGIN = 1.25;
const MAX_PIXEL_RATIO = 2;
const KEY_TURN_DEGREES = 15;
const KEY_MOVE_SHARE = 0.12;
const LOWEST_TILT_DEGREES = 5;
const ZOOM_STEP = 1.25;
const NEAREST_SHARE = 0.15;
const FARTHEST_SHARE = 4;
const ARROWS: Record<string, [right: number, up: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};

const VIEWER_KEYS = new Set([...Object.keys(ARROWS), "+", "=", "-", "0"]);

const LOOK_KEY = "model-look";
const FIRST_LOOK: Look = { surface: "texture", triangleLines: false, backFaces: false, bones: false };
let look: Look = keptLook();

function keptLook(): Look {
  try {
    return { ...FIRST_LOOK, ...(JSON.parse(localStorage.getItem(LOOK_KEY) ?? "{}") as Partial<Look>) };
  } catch {
    return FIRST_LOOK;
  }
}

function keepLook() {
  try {
    localStorage.setItem(LOOK_KEY, JSON.stringify(look));
  } catch (error) {
    console.warn("The look of the 3D viewer is not kept.", error);
  }
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let docked: Viewer[] = [];
let lastSeen: { label: string; pose: Pose | undefined; clip: HeldClip | undefined } | undefined;

const SLOT = "[data-turntable][data-model]";
export const turntableSlotOnPage = () => document.querySelector<HTMLElement>(SLOT);
const slotsOnPage = () => [...document.querySelectorAll<HTMLElement>(SLOT)];

const isLead = (viewer: Viewer) => docked.find((each) => each.isLoaded()) === viewer;
const othersBeside = (viewer: Viewer) => (docked.includes(viewer) ? docked.filter((each) => each !== viewer) : []);

function clockOf(viewer: Viewer): Viewer | undefined {
  const clip = viewer.clip();
  if (!clip) return undefined;
  const lengthIn = (each: Viewer) => each.lengthOf(clip) ?? -1;
  const holders = [viewer, ...othersBeside(viewer)].filter((each) => lengthIn(each) >= 0);
  return docked
    .concat(viewer)
    .find((each) => holders.includes(each) && holders.every((other) => lengthIn(other) <= lengthIn(each)));
}

type Held = { focused: HTMLElement | undefined; scrolled: Map<Element, number> };

const scrollersOf = ({ root }: Viewer) => [...root.querySelectorAll(".mv-tools, .mv-parts")];

export const heldInTurntable = (): Held => ({
  focused: docked.some(({ root }) => root.contains(document.activeElement))
    ? (document.activeElement as HTMLElement)
    : undefined,
  scrolled: new Map(docked.flatMap(scrollersOf).map((scroller) => [scroller, scroller.scrollTop])),
});

const labelOf = ({ dataset }: HTMLElement) => dataset.label ?? "3D model";
const saysOf = (slot: HTMLElement) => slot.dataset.says ?? labelOf(slot);

export function dockTurntables({ focused, scrolled }: Held) {
  const slots = slotsOnPage();
  const [first] = docked;
  const seen = first ? { label: first.label, pose: first.pose(), clip: (clockOf(first) ?? first).clip() } : lastSeen;
  lastSeen = slots.length || document.querySelector(".version-row, .asset-compare") ? seen : undefined;
  const spare = [...docked];
  const kept = slots.map(({ dataset }) => {
    const at = spare.findIndex(({ url }) => url === dataset.model);
    return at < 0 ? undefined : spare.splice(at, 1)[0];
  });
  for (const viewer of spare) viewer.close();
  docked = slots.map((slot, index) => {
    const label = labelOf(slot);
    const held = seen?.label === label ? seen : undefined;
    return kept[index] ?? openViewer(slot.dataset.model ?? "", label, held?.pose, held?.clip);
  });
  for (const [index, slot] of slots.entries()) {
    const viewer = docked[index] as Viewer;
    viewer.rename(saysOf(slot), slot.dataset.version);
    if (!viewer.window.open && viewer.root.parentElement !== slot) slot.replaceChildren(viewer.root);
  }
  for (const viewer of docked) viewer.pace();
  for (const [scroller, top] of scrolled) scroller.scrollTo(0, top);
  const keepsFocus = focused?.isConnected ? focused : document.querySelector<HTMLElement>(".asset-compare");
  if (focused) keepsFocus?.focus({ preventScroll: true });
}

function loadThree(): Promise<Modules> {
  return Promise.all([
    import(`${location.origin}/three.module.js`),
    import(`${location.origin}/three-gltf-loader.js`),
    import(`${location.origin}/three-orbit-controls.js`),
  ]) as Promise<Modules>;
}

function openViewer(url: string, label: string, pose?: Pose, clip?: HeldClip): Viewer {
  const root = document.createElement("div");
  root.className = "model-viewer";
  const stage = document.createElement("div");
  stage.className = "mv-stage";
  const el = document.createElement("div");
  el.className = "turntable-view";
  el.setAttribute("role", "img");
  el.tabIndex = 0;
  el.dataset.turning = "false";
  el.dataset.loaded = "false";
  stage.append(el);
  root.append(stage);
  const fullWindow = document.createElement("dialog");
  fullWindow.className = "mv-window";
  fullWindow.setAttribute("aria-label", label);
  document.body.append(fullWindow);
  root.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !VIEWER_KEYS.has(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
  });
  root.addEventListener("mousedown", (event) => {
    if ((event.target as Element).closest("button")) event.preventDefault();
  });
  root.addEventListener("touchstart", (event) => event.stopPropagation(), { passive: true });
  const closers: (() => void)[] = [];
  let open = true;
  const viewer: Viewer = {
    url,
    label,
    isLoaded: () => el.dataset.loaded === "true",
    rename(says, version) {
      root.dataset.version = version ?? "";
      if (!el.hasAttribute("role")) return;
      el.setAttribute(
        "aria-label",
        `${says}. Drag or use the arrow keys to turn it, Shift and an arrow to move it, plus and minus to zoom.`,
      );
    },
    pose: () => pose,
    take(next) {
      pose = next;
    },
    pace() {},
    refresh() {},
    clip: () => clip,
    lengthOf: () => undefined,
    playWith() {},
    follow(next) {
      clip = next;
    },
    showMoment() {},
    root,
    window: fullWindow,
    close() {
      open = false;
      for (const close of closers.splice(0).reverse()) close();
      root.remove();
      fullWindow.remove();
    },
  };
  void loadThree()
    .then((modules) => (open ? show(modules, viewer, { root, stage, el, fullWindow }, closers, () => open) : undefined))
    .catch((error) => {
      if (!open) return;
      console.error(error);
      el.dataset.failed = "true";
      el.removeAttribute("role");
      el.removeAttribute("aria-label");
      el.textContent = "The model could not be shown.";
    });
  return viewer;
}

type Places = { root: HTMLElement; stage: HTMLElement; el: HTMLElement; fullWindow: HTMLDialogElement };

async function show(
  [three, { GLTFLoader }, { OrbitControls }]: Modules,
  viewer: Viewer,
  { root, stage, el, fullWindow }: Places,
  closers: (() => void)[],
  isOpen: () => boolean,
) {
  const renderer = new three.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, MAX_PIXEL_RATIO));
  renderer.outputColorSpace = three.SRGBColorSpace;
  el.append(renderer.domElement);
  const scene = new three.Scene();
  scene.add(new three.HemisphereLight(0xf2efe8, 0x1a1b20, 2.2));
  const key = new three.DirectionalLight(0xfff4e6, 2.4);
  key.position.set(2, 4, 3);
  scene.add(key);
  const camera = new three.PerspectiveCamera(FIELD_OF_VIEW, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.autoRotateSpeed = TURN_SPEED;
  closers.push(() => {
    controls.dispose();
    disposeAll(scene, three);
    renderer.dispose();
    renderer.forceContextLoss();
  });

  const centre = new three.Vector3();
  let distance = 1;
  let radius = 1;
  let player: ClipPlayer | undefined;
  const shareClip = () => {
    const clip = viewer.clip();
    if (clip) for (const other of othersBeside(viewer)) other.follow(clip);
  };

  const draw = () => renderer.render(scene, camera);
  let isFollowing = false;
  const share = () => {
    const pose = isFollowing || !viewer.isLoaded() ? undefined : viewer.pose();
    if (pose) for (const other of othersBeside(viewer)) other.take(pose);
  };
  const framing = () => {
    const up = three.MathUtils.degToRad(FIELD_OF_VIEW / 2);
    const across = Math.atan(Math.tan(up) * camera.aspect);
    return (radius * FRAMING_MARGIN) / Math.sin(Math.min(up, across));
  };
  const reframe = () => {
    const next = framing();
    controls.maxDistance = next * FARTHEST_SHARE;
    camera.position
      .sub(controls.target)
      .multiplyScalar(next / distance)
      .add(controls.target);
    distance = next;
    controls.update();
  };
  const fit = () => {
    const { width, height } = el.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    reframe();
    draw();
  };
  const resized = new ResizeObserver(fit);
  resized.observe(el);
  closers.push(() => resized.disconnect());

  let onScreen = false;
  let isHeld = false;
  let frame = 0;
  let before = 0;
  const tick = (now: number) => {
    if (player?.moment().isPlaying && clockOf(viewer) === viewer) {
      player.advance((now - before) / 1000);
      viewer.showMoment();
      shareClip();
    }
    before = now;
    controls.update();
    draw();
    frame = requestAnimationFrame(tick);
    pace();
  };
  const pace = () => {
    const isReady = onScreen && el.dataset.loaded === "true";
    const isTurning = isReady && !isHeld && !reducedMotion.matches && isLead(viewer);
    const isDrawing = isTurning || (isReady && Boolean(player?.moment().isPlaying));
    controls.autoRotate = isTurning;
    el.dataset.turning = String(isTurning);
    el.dataset.drawing = String(isDrawing);
    if (isDrawing && !frame) {
      before = performance.now();
      frame = requestAnimationFrame(tick);
    }
    if (!isDrawing && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };
  const seen = new IntersectionObserver(([entry]) => {
    onScreen = Boolean(entry?.isIntersecting);
    pace();
  });
  seen.observe(el);
  reducedMotion.addEventListener("change", pace);

  const report = () => {
    const degrees = Math.round(three.MathUtils.radToDeg(controls.getAzimuthalAngle()));
    el.dataset.azimuth = String(three.MathUtils.euclideanModulo(degrees, 360));
    el.dataset.distance = String(controls.getDistance());
    el.dataset.framing = String(distance);
    el.dataset.moved = String(controls.target.distanceTo(centre) > radius / 1000);
  };
  const settle = () => {
    controls.update();
    report();
    draw();
    share();
  };
  const hold = () => {
    isHeld = true;
    pace();
    share();
  };
  const reset = () => {
    lookFrom(MODEL_VIEWS["Three-quarter"]);
    isHeld = Boolean(player?.moment().isPlaying);
    pace();
    settle();
  };
  const lookFrom = (direction: readonly [number, number, number]) => {
    controls.target.copy(centre);
    camera.position.copy(centre).add(new three.Vector3(...direction).normalize().multiplyScalar(distance));
  };
  const turnBy = (right: number, up: number) => {
    const offset = new three.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
    offset.theta += three.MathUtils.degToRad(right * KEY_TURN_DEGREES);
    const lowest = three.MathUtils.degToRad(LOWEST_TILT_DEGREES);
    const tilted = offset.phi - three.MathUtils.degToRad(up * KEY_TURN_DEGREES);
    offset.phi = three.MathUtils.clamp(tilted, lowest, Math.PI - lowest);
    camera.position.setFromSpherical(offset).add(controls.target);
  };
  const moveBy = (right: number, up: number) => {
    const step = new three.Vector3(right, up, 0).multiplyScalar(radius * KEY_MOVE_SHARE);
    step.applyQuaternion(camera.quaternion);
    camera.position.sub(step);
    controls.target.sub(step);
  };
  const zoom = (step: 1 | -1) => {
    hold();
    const offset = camera.position.clone().sub(controls.target);
    offset.multiplyScalar(step === 1 ? 1 / ZOOM_STEP : ZOOM_STEP);
    offset.clampLength(controls.minDistance, controls.maxDistance);
    camera.position.copy(controls.target).add(offset);
    settle();
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const arrow = ARROWS[event.key];
    const run = arrow
      ? () => {
          hold();
          if (event.shiftKey) moveBy(...arrow);
          else turnBy(...arrow);
          settle();
        }
      : { "+": () => zoom(1), "=": () => zoom(1), "-": () => zoom(-1), "0": reset }[event.key];
    run?.();
  };
  controls.addEventListener("start", hold);
  controls.addEventListener("change", () => {
    draw();
    share();
  });
  controls.addEventListener("end", report);
  renderer.domElement.addEventListener("dblclick", reset);
  renderer.domElement.addEventListener("webglcontextrestored", draw);
  closers.push(() => {
    seen.disconnect();
    reducedMotion.removeEventListener("change", pace);
    cancelAnimationFrame(frame);
    frame = 0;
  });

  const answer = await fetch(viewer.url);
  if (!answer.ok) throw new Error(`${viewer.url}: ${answer.status}`);
  const file = await answer.arrayBuffer();
  const loaded = await new GLTFLoader().parseAsync(file, three.LoaderUtils.extractUrlBase(viewer.url));
  const model = loaded.scene;
  if (!isOpen()) return disposeAll(model, three);
  const textures = await loaded.parser.getDependencies("texture");
  if (!isOpen()) return disposeAll(model, three);
  const clipsInFile: { name?: string }[] = loaded.parser.json.animations ?? [];
  const { meshes, facts, bounds } = readModel(three, model, {
    unreadTextures: textures.filter((texture) => !texture).length,
    bytes: file.byteLength,
    clips: clipsInFile.map(({ name }, index) => name || `clip ${index + 1}`),
    materialInFile: (material) => loaded.parser.associations.get(material)?.materials,
  });
  const dress = dressModel(three, model, meshes, facts);
  closers.push(dress.dispose);
  scene.add(model);
  if (dress.skeleton) scene.add(dress.skeleton);
  bounds.getCenter(centre);
  radius = bounds.getBoundingSphere(new three.Sphere()).radius || 1;
  distance = framing();
  camera.near = radius / 50;
  camera.far = radius * 1000;
  controls.minDistance = radius * NEAREST_SHARE;
  controls.maxDistance = distance * FARTHEST_SHARE;
  lookFrom(MODEL_VIEWS["Three-quarter"]);
  controls.update();

  const hidden = new Set<number>();
  let isMoving = false;

  const change = (changed: Partial<Look>) => {
    look = { ...look, ...changed };
    refresh();
    for (const other of othersBeside(viewer)) other.refresh();
    keepLook();
  };
  const tools = modelTools({
    view(name: ModelView) {
      hold();
      lookFrom(MODEL_VIEWS[name]);
      settle();
    },
    zoom,
    reset,
    toggleMove() {
      isMoving = !isMoving;
      steer();
      refresh();
    },
    toggleFull: () => (fullWindow.open ? fullWindow.close() : fill()),
    change,
    togglePart(index) {
      if (!hidden.delete(index)) hidden.add(index);
      refresh();
    },
  });
  const steer = () => {
    controls.touches.ONE = isMoving ? three.TOUCH.PAN : three.TOUCH.ROTATE;
    controls.mouseButtons.LEFT = isMoving ? three.MOUSE.PAN : three.MOUSE.ROTATE;
    renderer.domElement.style.touchAction =
      isMoving || fullWindow.open || root.closest(".asset-view") ? "none" : "pan-y";
    if (isMoving) hold();
  };
  const refresh = () => {
    dress.apply(look, hidden);
    tools.show({ look, facts, parts: dress.parts(hidden), isMoving, isFull: fullWindow.open });
    draw();
  };
  const missingClip = document.createElement("p");
  missingClip.className = "mv-no-clip";
  missingClip.setAttribute("role", "status");
  stage.append(missingClip);
  let wanted = viewer.clip();
  const tellMissing = () => {
    const { version } = root.dataset;
    const isNamedAlike = wanted && facts.clips.includes(wanted.name);
    const isMissing = wanted && indexOfClip(facts.clips, wanted) < 0;
    const says = isMissing
      ? `${version ? `Version ${version}` : "This model"} has no ${isNamedAlike ? "other " : ""}clip ${wanted?.name}`
      : "";
    if (missingClip.textContent !== says) missingClip.textContent = says;
  };
  const { rename } = viewer;
  viewer.rename = (says, version) => {
    rename(says, version);
    tellMissing();
  };
  viewer.clip = () => {
    const moment = player?.moment();
    const named = nameOfClip(facts.clips, moment?.chosen ?? -1);
    if (!moment || !named) return wanted;
    return { ...named, seconds: moment.seconds, isPlaying: moment.isPlaying, loops: moment.loops };
  };
  viewer.follow = (clip) => {
    wanted = clip;
    const index = indexOfClip(facts.clips, clip);
    if (index < 0) player?.rest();
    else player?.follow(index, clip);
    tellMissing();
    viewer.showMoment();
    draw();
    pace();
  };
  const offerClips = () => {
    const clips = clipPlayer(three, model, loaded.animations);
    player = clips;
    viewer.lengthOf = (clip) => loaded.animations[indexOfClip(facts.clips, clip)]?.duration;
    viewer.playWith = (act) => {
      act(clips);
      wanted = viewer.clip();
      tellMissing();
      hold();
      viewer.showMoment();
      draw();
      shareClip();
    };
    const onTheClock = (act: (player: ClipPlayer) => void) => (clockOf(viewer) ?? viewer).playWith(act);
    const bar = clipTools(facts.clips, {
      play: (clip) => viewer.playWith((each) => each.play(clip)),
      toggle: () => onTheClock((each) => each.toggle()),
      seek: (seconds) => onTheClock((each) => each.seek(seconds)),
      step: (frames) => onTheClock((each) => each.step(frames)),
      toggleLoop: () => onTheClock((each) => each.toggleLoop()),
      setSpeed(speed) {
        onTheClock((each) => each.setSpeed(speed));
        for (const each of [viewer, ...othersBeside(viewer)]) each.showMoment();
      },
    });
    viewer.showMoment = () => bar.show(clips.moment());
    viewer.showMoment();
    tools.below.prepend(bar.element);
    const keys: Record<string, () => void> = {
      " ": () => onTheClock((each) => each.toggle()),
      ",": () => onTheClock((each) => each.step(-1)),
      ".": () => onTheClock((each) => each.step(1)),
    };
    const onClipKey = (event: KeyboardEvent) => {
      const run = keys[event.key];
      const pressesAControl =
        event.key === " " && (event.target as Element).closest("button, a, summary, [type=checkbox]");
      if (!run || pressesAControl || event.defaultPrevented || isTyping(event.target)) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key !== " " || !event.repeat) run();
    };
    root.addEventListener("keydown", onClipKey);
    document.addEventListener("keydown", onClipKey);
    return () => document.removeEventListener("keydown", onClipKey);
  };
  const onLookKey = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || isTyping(event.target) || !isLead(viewer)) return;
    const changed = lookOfKey(event.key, look);
    if (changed) change(changed);
  };
  document.addEventListener("keydown", onLookKey);
  closers.push(() => document.removeEventListener("keydown", onLookKey));
  if (loaded.animations.length) closers.push(offerClips());
  if (wanted) viewer.follow(wanted);
  const settleIn = () => {
    steer();
    refresh();
    fit();
    el.focus({ preventScroll: true });
  };
  const fill = () => {
    fullWindow.append(root);
    fullWindow.showModal();
    settleIn();
  };
  fullWindow.addEventListener("close", () => {
    if (!isOpen()) return;
    slotsOnPage()[docked.indexOf(viewer)]?.replaceChildren(root);
    settleIn();
  });
  root.addEventListener("keydown", onKey);

  const opensAt = viewer.pose();
  const place = (pose: Pose) => {
    isHeld = pose.isHeld;
    controls.target.copy(centre).addScaledVector(pose.aim, radius);
    camera.position.copy(controls.target).addScaledVector(pose.from, distance);
    controls.update();
  };
  viewer.take = (pose) => {
    isFollowing = true;
    place(pose);
    isFollowing = false;
    report();
    draw();
    pace();
  };
  viewer.pace = pace;
  viewer.refresh = refresh;
  viewer.pose = () => ({
    from: camera.position.clone().sub(controls.target).divideScalar(distance),
    aim: controls.target.clone().sub(centre).divideScalar(radius),
    isHeld,
  });
  if (opensAt) place(opensAt);

  stage.append(tools.onStage);
  root.append(tools.below);
  el.dataset.loaded = "true";
  steer();
  refresh();
  report();
  fit();
  pace();
  for (const other of othersBeside(viewer)) other.pace();
}

function disposeAll(root: Three.Object3D, three: typeof Three) {
  root.traverse((node) => {
    const mesh = node as Three.Mesh;
    mesh.geometry?.dispose();
    for (const material of [mesh.material ?? []].flat()) {
      for (const value of Object.values(material)) if (value instanceof three.Texture) value.dispose();
      material.dispose();
    }
  });
}
