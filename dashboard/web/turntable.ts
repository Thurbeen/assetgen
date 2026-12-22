import type * as Three from "three";
import type { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { OrbitControls } from "three/addons/controls/OrbitControls.js";

type Modules = [typeof Three, { GLTFLoader: typeof GLTFLoader }, { OrbitControls: typeof OrbitControls }];

type Viewer = { url: string; el: HTMLElement; close(): void };

const TURN_SPEED = 1.2;
const FIELD_OF_VIEW = 32;
const FRAMING_MARGIN = 1.25;
const MAX_PIXEL_RATIO = 2;
const KEY_TURN_DEGREES = 15;
const KEY_TURNS: Record<string, number> = { ArrowLeft: -KEY_TURN_DEGREES, ArrowRight: KEY_TURN_DEGREES };

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
let docked: Viewer | undefined;

export const turntableFocused = () => docked !== undefined && document.activeElement === docked.el;

export function dockTurntable(slot: HTMLElement | null, refocus = false) {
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
  if (docked.el.parentElement !== slot) slot.replaceChildren(docked.el);
  if (refocus) docked.el.focus({ preventScroll: true });
}

function loadThree(): Promise<Modules> {
  return Promise.all([
    import(`${location.origin}/three.module.js`),
    import(`${location.origin}/three-gltf-loader.js`),
    import(`${location.origin}/three-orbit-controls.js`),
  ]) as Promise<Modules>;
}

function openViewer(url: string, label: string): Viewer {
  const el = document.createElement("div");
  el.className = "turntable-view";
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", `${label}. Drag or use the left and right arrow keys to turn it.`);
  el.tabIndex = 0;
  el.dataset.turning = "false";
  el.dataset.loaded = "false";
  const closers: (() => void)[] = [];
  let open = true;
  const viewer: Viewer = {
    url,
    el,
    close() {
      open = false;
      for (const close of closers.splice(0).reverse()) close();
      el.remove();
    },
  };
  void loadThree()
    .then((modules) => (open ? show(modules, url, el, closers, () => open) : undefined))
    .catch(() => {
      if (!open) return;
      el.dataset.failed = "true";
      el.removeAttribute("role");
      el.removeAttribute("aria-label");
      el.textContent = "The model could not be shown.";
    });
  return viewer;
}

async function show(
  [three, { GLTFLoader }, { OrbitControls }]: Modules,
  url: string,
  el: HTMLElement,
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
  controls.enablePan = false;
  renderer.domElement.style.touchAction = "pan-y";
  controls.autoRotateSpeed = TURN_SPEED;
  closers.push(() => {
    controls.dispose();
    disposeAll(scene, three);
    renderer.dispose();
    renderer.forceContextLoss();
  });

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
  let drivenByKeys = false;
  let frame = 0;
  const tick = () => {
    controls.update();
    draw();
    frame = requestAnimationFrame(tick);
  };
  const pace = () => {
    const turning = onScreen && !drivenByKeys && !reducedMotion.matches && el.dataset.loaded === "true";
    controls.autoRotate = turning;
    el.dataset.turning = String(turning);
    if (turning && !frame) frame = requestAnimationFrame(tick);
    if (!turning && frame) {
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
  const reset = () => {
    controls.reset();
    draw();
  };
  const showAzimuth = () => {
    const degrees = Math.round(three.MathUtils.radToDeg(controls.getAzimuthalAngle()));
    el.dataset.azimuth = String(three.MathUtils.euclideanModulo(degrees, 360));
  };
  const turnByKey = (event: KeyboardEvent) => {
    const degrees = KEY_TURNS[event.key];
    const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
    if (degrees === undefined || modified || el.dataset.loaded !== "true") return;
    event.preventDefault();
    drivenByKeys = true;
    pace();
    const offset = camera.position.clone().sub(controls.target);
    offset.applyAxisAngle(camera.up, three.MathUtils.degToRad(degrees));
    camera.position.copy(controls.target).add(offset);
    controls.update();
    showAzimuth();
    draw();
  };
  const handBackToAutoTurn = () =>
    queueMicrotask(() => {
      if (document.activeElement === el || !el.isConnected) return;
      drivenByKeys = false;
      pace();
    });
  el.addEventListener("keydown", turnByKey);
  el.addEventListener("blur", handBackToAutoTurn);
  controls.addEventListener("change", draw);
  controls.addEventListener("end", showAzimuth);
  renderer.domElement.addEventListener("dblclick", reset);
  closers.push(() => {
    seen.disconnect();
    reducedMotion.removeEventListener("change", pace);
    el.removeEventListener("keydown", turnByKey);
    el.removeEventListener("blur", handBackToAutoTurn);
    cancelAnimationFrame(frame);
    frame = 0;
  });

  const model = (await new GLTFLoader().loadAsync(url)).scene;
  if (!isOpen()) return disposeAll(model, three);
  scene.add(model);
  const bounds = new three.Box3().setFromObject(model);
  const centre = bounds.getCenter(new three.Vector3());
  const radius = bounds.getBoundingSphere(new three.Sphere()).radius || 1;
  const distance = (radius * FRAMING_MARGIN) / Math.sin(three.MathUtils.degToRad(FIELD_OF_VIEW / 2));
  camera.position.copy(centre).add(new three.Vector3(0.6, 0.35, 1).normalize().multiplyScalar(distance));
  camera.near = distance / 100;
  camera.far = distance * 100;
  controls.target.copy(centre);
  controls.minDistance = radius;
  controls.maxDistance = distance * 4;
  controls.update();
  controls.saveState();
  el.dataset.loaded = "true";
  showAzimuth();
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
