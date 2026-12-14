import base64
import html
import json
from pathlib import Path

from . import asset
from .errors import AssetError

THREE = "https://cdn.jsdelivr.net/npm/three@0.187.0"

TEMPLATE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  html, body { margin: 0; height: 100%; background: #eef1f5; font: 14px system-ui, sans-serif; color: #223; }
  #view { position: fixed; inset: 0; }
  #bar { position: fixed; top: 12px; left: 12px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  #bar button, #bar select { padding: 6px 12px; border: 1px solid #b8c0cc; border-radius: 6px; background: #fff; }
  #bar button.on { background: #2f6fde; border-color: #2f6fde; color: #fff; }
</style>
<script type="importmap">
{"imports": {"three": "__THREE__/build/three.module.js", "three/addons/": "__THREE__/examples/jsm/"}}
</script>
</head>
<body>
<div id="view"></div>
<div id="bar"><strong>__TITLE__</strong><select id="model"></select><span id="clips"></span></div>
<script type="module">
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const MODELS = __MODELS__;
const view = document.getElementById("view");
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
view.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xeef1f5);
scene.add(new THREE.HemisphereLight(0xffffff, 0xb0b8c4, 2.2));
const sun = new THREE.DirectionalLight(0xffffff, 1.8);
sun.position.set(3, 6, 4);
scene.add(sun);
const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 200);
const controls = new OrbitControls(camera, renderer.domElement);
const clock = new THREE.Clock();
const loader = new GLTFLoader();
let shown = null, mixer = null;

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}

async function show(name) {
  const buffer = await (await fetch(MODELS[name])).arrayBuffer();
  const gltf = await loader.parseAsync(buffer, "");
  if (shown) scene.remove(shown);
  shown = gltf.scene;
  scene.add(shown);
  const box = new THREE.Box3().setFromObject(shown);
  const size = box.getSize(new THREE.Vector3()).length();
  const centre = box.getCenter(new THREE.Vector3());
  controls.target.copy(centre);
  camera.position.copy(centre).add(new THREE.Vector3(0.6, 0.35, 1).multiplyScalar(size * 1.3));
  mixer = new THREE.AnimationMixer(shown);
  const clips = document.getElementById("clips");
  clips.replaceChildren();
  for (const clip of gltf.animations) {
    const button = document.createElement("button");
    button.textContent = clip.name;
    button.onclick = () => {
      mixer.stopAllAction();
      mixer.clipAction(clip).reset().play();
      clips.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === button));
    };
    clips.appendChild(button);
  }
}

const picker = document.getElementById("model");
for (const name of Object.keys(MODELS)) picker.add(new Option(name, name));
picker.hidden = Object.keys(MODELS).length < 2;
picker.onchange = () => show(picker.value);
addEventListener("resize", resize);
resize();
show(Object.keys(MODELS)[0]);
renderer.setAnimationLoop(() => {
  if (mixer) mixer.update(clock.getDelta());
  controls.update();
  renderer.render(scene, camera);
});
</script>
</body>
</html>
"""


def data_url(path: Path) -> str:
    if not path.is_file():
        raise AssetError(f"{path} does not exist")
    return "data:model/gltf-binary;base64," + base64.b64encode(path.read_bytes()).decode()


def write(folder: Path, out: Path | None, extras: dict[str, Path]) -> Path:
    folder = Path(folder)
    if folder.resolve().name in extras:
        raise AssetError(
            f"--extra {folder.resolve().name} would hide the asset's own model; give the extra another name"
        )
    out = out or asset.stage_dir(folder, "page") / "page.html"
    out.parent.mkdir(parents=True, exist_ok=True)
    models = {folder.resolve().name: data_url(asset.path(folder, "model.glb"))}
    models |= {name: data_url(path) for name, path in extras.items()}
    title = html.escape(folder.resolve().name)
    page = TEMPLATE.replace("__THREE__", THREE).replace("__TITLE__", title)
    out.write_text(page.replace("__MODELS__", json.dumps(models).replace("<", "\\u003c")))
    asset.record_page(folder, out, extras)
    return out
