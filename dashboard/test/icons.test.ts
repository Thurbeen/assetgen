import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileOf, ICON_SIZES, iconProblems, MASTER, SMALL } from "../../brand/icons.ts";

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(DASHBOARD, "src", "server.ts");

let root: string;
let base: string;
let server: ChildProcess;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "assetsmith-icons-"));
  mkdirSync(join(root, "store"));
  writeFileSync(
    join(root, "dashboard.json"),
    JSON.stringify({ title: "Fixture Forge", projects: [{ id: "fixture", store: join(root, "store") }] }),
  );
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [
    SERVER,
    "--config",
    join(root, "dashboard.json"),
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
  ]);
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/summary`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("the server did not start");
});

after(() => {
  server.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

const linked = (html: string, rel: string) =>
  [...html.matchAll(/<link ([^>]+)>/g)]
    .map(([, attributes]) =>
      Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])),
    )
    .filter((link) => link.rel === rel);

test("the page links the small icon as its favicon, with a PNG fallback, and serves both", async () => {
  const html = await (await fetch(`${base}/`)).text();
  const icons = linked(html, "icon");
  assert.deepEqual(
    icons.map((link) => [link.href, link.type]),
    [
      ["/icon-small.svg", "image/svg+xml"],
      [`/${fileOf(32)}`, "image/png"],
    ],
  );
  const svg = await fetch(`${base}/icon-small.svg`);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.equal(await svg.text(), readFileSync(SMALL, "utf8"));
  const png = await fetch(`${base}/${fileOf(32)}`);
  assert.equal(png.status, 200);
  assert.equal(png.headers.get("content-type"), "image/png");
  const touch = linked(html, "apple-touch-icon").map((link) => link.href);
  assert.deepEqual(touch, [`/${fileOf(180)}`]);
});

test("the web app manifest takes its name from the dashboard title and serves the master's PNGs", async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.deepEqual(
    linked(html, "manifest").map((link) => link.href),
    ["/manifest.webmanifest"],
  );
  const response = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(response.headers.get("content-type"), "application/manifest+json; charset=utf-8");
  const manifest = (await response.json()) as {
    name: string;
    short_name: string;
    theme_color: string;
    background_color: string;
    icons: { src: string; sizes: string }[];
  };
  const pageThemeColour = /name="theme-color" content="([^"]+)"/.exec(
    readFileSync(join(DASHBOARD, "web", "index.html"), "utf8"),
  )?.[1];
  assert.ok(pageThemeColour);
  assert.equal(manifest.theme_color, pageThemeColour);
  assert.equal(manifest.background_color, pageThemeColour);
  assert.equal(manifest.name, "Fixture Forge");
  assert.equal(manifest.short_name, "Fixture Forge");
  assert.deepEqual(
    manifest.icons.map((icon) => icon.sizes),
    ["192x192", "512x512", "any"],
  );
  for (const icon of manifest.icons) assert.equal((await fetch(`${base}${icon.src}`)).status, 200, icon.src);
  assert.equal(await (await fetch(`${base}/icon.svg`)).text(), readFileSync(MASTER, "utf8"));
});

test("the build exported every dashboard icon from the current masters", () => {
  assert.deepEqual(iconProblems(join(DASHBOARD, "dist"), ICON_SIZES.dashboard), []);
});
