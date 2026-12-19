import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ICON_SIZES, iconProblems, MASTER, SMALL } from "../../brand/icons.ts";
import { webManifest } from "../src/server.ts";

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(DASHBOARD, "dist");

test("the web app manifest takes its name from the dashboard title and its colour from the page", () => {
  const manifest = webManifest({ title: "Fixture Forge", projects: [] });
  const pageThemeColour = /name="theme-color" content="([^"]+)"/.exec(
    readFileSync(join(DASHBOARD, "web", "index.html"), "utf8"),
  )?.[1];
  assert.ok(pageThemeColour);
  assert.equal(manifest.name, "Fixture Forge");
  assert.equal(manifest.short_name, "Fixture Forge");
  assert.equal(manifest.theme_color, pageThemeColour);
  assert.equal(manifest.background_color, pageThemeColour);
  assert.deepEqual(
    manifest.icons.map((icon) => [icon.src, icon.sizes]),
    [
      ["/192x192.png", "192x192"],
      ["/512x512.png", "512x512"],
      ["/icon.svg", "any"],
    ],
  );
});

test("the build exported every dashboard icon from the current masters, and copied both SVGs", () => {
  assert.deepEqual(iconProblems(DIST, ICON_SIZES.dashboard), []);
  assert.equal(readFileSync(join(DIST, "icon.svg"), "utf8"), readFileSync(MASTER, "utf8"));
  assert.equal(readFileSync(join(DIST, "icon-small.svg"), "utf8"), readFileSync(SMALL, "utf8"));
});
