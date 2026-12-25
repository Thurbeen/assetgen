import type * as Three from "three";
import type { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { dressModel, type Look, readModel } from "./model-look.ts";
import { MODEL_VIEWS, type ModelView, modelTools } from "./model-tools.ts";

type Modules = [typeof Three, { GLTFLoader: typeof GLTFLoader }, { OrbitControls: typeof OrbitControls }];

type Viewer = { url: string; root: HTMLElement; docked(): void; close(): void };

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

const LOOK_KEY = "model-look";
const FIRST_LOOK: Look = { surface: "texture", triangles: "off", backFaces: false, bones: false };
let look: Look = keptLook();

function keptLook(): Look {
  try {
    return { ...FIRST_LOOK, ...(JSON.parse(localStorage.getItem(LOOK_KEY) ?? "{}") as Partial<Look>) };
  } catch {
    return FIRST_LOOK;
  }
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let docked: Viewer | undefined;

export const focusedInTurntable = (): HTMLElement | undefined =>
  docked?.root.contains(document.activeElement) ? (document.activeElement as HTMLElement) : undefined;

export function dockTurntable(slot: HTMLElement | null, refocus?: HTMLElement) {
  const url = slot?.dataset.model;
  if (!slot || !url) {
    docked?.close();
    docked = undefined;
    return;
  }
  if (docked?.url !== url) {
    docked?.close();
    docked = openViewer(url, slot.dataset.label ?? "3D model");
  }
  if (docked.root.parentElement !== slot) {
    slot.replaceChildren(docked.root);
    docked.docked();
  }
  if (refocus?.isConnected) refocus.focus({ preventScroll: true });
}

function loadThree(): Promise<Modules> {
  return Promise.all([
    import(`${location.origin}/three.module.js`),
    import(`${location.origin}/three-gltf-loader.js`),
    import(`${location.origin}/three-orbit-controls.js`),
  ]) as Promise<Modules>;
}

function openViewer(url: string, label: string): Viewer {
  const root = document.createElement("div");
  root.className = "model-viewer";
  const stage = document.createElement("div");
  stage.className = "mv-stage";
  const el = document.createElement("div");
  el.className = "turntable-view";
  el.setAttribute("role", "img");
  el.setAttribute(
    "aria-label",
    `${label}. Drag or use the arrow keys to turn it, Shift and an arrow to move it, plus and minus to zoom.`,
  );
  el.tabIndex = 0;
  el.dataset.turning = "false";
  el.dataset.loaded = "false";
  stage.append(el);
  root.append(stage);
  root.addEventListener("touchstart", (event) => event.stopPropagation(), { passive: true });
  const closers: (() => void)[] = [];
  let open = true;
  const viewer: Viewer = {
    url,
    root,
    docked: () => {
      if (root.popover) root.showPopover();
    },
    close() {
      open = false;
      for (const close of closers.splice(0).reverse()) close();
      root.remove();
    },
  };
  void loadThree()
    .then((modules) => (open ? show(modules, url, { root, stage, el }, closers, () => open) : undefined))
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

type Places = { root: HTMLElement; stage: HTMLElement; el: HTMLElement };

async function show(
  [three, { GLTFLoader }, { OrbitControls }]: Modules,
  url: string,
  { root, stage, el }: Places,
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
  let mixer: Three.AnimationMixer | undefined;
  let playing: string | undefined;

  const draw = () => renderer.render(scene, camera);
  const fit = () => {
    const { width, height } = el.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  };
  const resized = new ResizeObserver(fit);
  resized.observe(el);
  closers.push(() => resized.disconnect());

  let onScreen = false;
  let isDriven = false;
  let isHeld = false;
  let frame = 0;
  let before = 0;
  const tick = (now: number) => {
    if (playing) mixer?.update((now - before) / 1000);
    before = now;
    controls.update();
    draw();
    frame = requestAnimationFrame(tick);
  };
  const pace = () => {
    const isReady = onScreen && el.dataset.loaded === "true";
    const isTurning = isReady && !isDriven && !isHeld && !reducedMotion.matches;
    const isDrawing = isTurning || (isReady && playing !== undefined);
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
    el.dataset.moved = String(controls.target.distanceTo(centre) > radius / 1000);
  };
  const settle = () => {
    controls.update();
    report();
    draw();
  };
  const hold = () => {
    isHeld = true;
    pace();
  };
  const reset = () => {
    controls.reset();
    isHeld = false;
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
    if (event.altKey || event.ctrlKey || event.metaKey || el.dataset.loaded !== "true") return;
    const arrow = ARROWS[event.key];
    const run = arrow
      ? () => {
          isDriven = true;
          pace();
          if (event.shiftKey) moveBy(...arrow);
          else turnBy(...arrow);
          settle();
        }
      : { "+": () => zoom(1), "=": () => zoom(1), "-": () => zoom(-1), "0": reset }[event.key];
    if (!run) return;
    event.preventDefault();
    event.stopPropagation();
    run();
  };
  const handBackToAutoTurn = () =>
    queueMicrotask(() => {
      if (document.activeElement === el || !el.isConnected) return;
      isDriven = false;
      pace();
    });
  el.addEventListener("keydown", onKey);
  el.addEventListener("blur", handBackToAutoTurn);
  controls.addEventListener("change", draw);
  controls.addEventListener("end", report);
  renderer.domElement.addEventListener("dblclick", reset);
  closers.push(() => {
    seen.disconnect();
    reducedMotion.removeEventListener("change", pace);
    cancelAnimationFrame(frame);
    frame = 0;
  });

  const loaded = await new GLTFLoader().loadAsync(url);
  const model = loaded.scene;
  if (!isOpen()) return disposeAll(model, three);
  const { meshes, facts } = readModel(
    model,
    loaded.animations.map(({ name }, index) => name || `clip ${index + 1}`),
  );
  const dress = dressModel(three, model, meshes, facts);
  closers.push(dress.dispose);
  scene.add(model);
  if (dress.skeleton) scene.add(dress.skeleton);
  const bounds = new three.Box3().setFromObject(model);
  bounds.getCenter(centre);
  radius = bounds.getBoundingSphere(new three.Sphere()).radius || 1;
  distance = (radius * FRAMING_MARGIN) / Math.sin(three.MathUtils.degToRad(FIELD_OF_VIEW / 2));
  camera.near = distance / 100;
  camera.far = distance * 100;
  controls.minDistance = radius * NEAREST_SHARE;
  controls.maxDistance = distance * FARTHEST_SHARE;
  lookFrom(MODEL_VIEWS["Three-quarter"]);
  controls.update();
  controls.saveState();

  const hidden = new Set<number>();
  let isMoving = false;
  let isFull = false;
  if (loaded.animations.length) mixer = new three.AnimationMixer(model);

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
    toggleFull: () => fill(!isFull),
    change(changed) {
      look = { ...look, ...changed };
      localStorage.setItem(LOOK_KEY, JSON.stringify(look));
      refresh();
    },
    togglePart(index) {
      if (!hidden.delete(index)) hidden.add(index);
      refresh();
    },
    play(clip) {
      const isPaused = playing !== clip;
      const animation = loaded.animations[facts.clips.indexOf(clip)];
      if (isPaused && animation) {
        for (const other of loaded.animations) if (other !== animation) mixer?.clipAction(other).stop();
        mixer?.clipAction(animation).play();
      }
      playing = isPaused ? clip : undefined;
      pace();
      refresh();
    },
  });
  const steer = () => {
    controls.touches.ONE = isMoving ? three.TOUCH.PAN : three.TOUCH.ROTATE;
    controls.mouseButtons.LEFT = isMoving ? three.MOUSE.PAN : three.MOUSE.ROTATE;
    renderer.domElement.style.touchAction = isMoving || isFull ? "none" : "pan-y";
    if (isMoving) hold();
  };
  const refresh = () => {
    dress.apply(look, hidden);
    tools.show({ look, facts, parts: dress.parts(hidden), isMoving, isFull, ...(playing ? { playing } : {}) });
    draw();
  };
  const fill = (full: boolean) => {
    isFull = full;
    root.popover = full ? "manual" : null;
    if (full) root.showPopover();
    steer();
    refresh();
    fit();
    el.focus({ preventScroll: true });
  };
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !isFull) return;
    event.preventDefault();
    event.stopPropagation();
    fill(false);
  });

  stage.append(tools.onStage);
  root.append(tools.below);
  el.dataset.loaded = "true";
  steer();
  refresh();
  report();
  fit();
  pace();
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
