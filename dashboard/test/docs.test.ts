import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { CAPABILITIES, PAGE_PLUMBING } from "../../core/src/capabilities.ts";
import { MOVED_PAGES } from "../src/server.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const DOCS = execFileSync("git", ["ls-files", "*.md"], { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((path) => path !== "");

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const withoutCodeBlocks = (text: string) => text.replace(/^```[\s\S]*?^```/gm, "");

function headingSlugs(path: string): Set<string> {
  const slugs = new Set<string>();
  const seen = new Map<string, number>();
  for (const [, heading] of withoutCodeBlocks(read(path)).matchAll(/^#{1,6} +(.+?) *#*$/gm)) {
    const base = (heading as string)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    slugs.add(count === 0 ? base : `${base}-${count}`);
  }
  return slugs;
}

function brokenLinks(path: string): string[] {
  const broken: string[] = [];
  for (const [, target] of withoutCodeBlocks(read(path)).matchAll(/\]\(([^)\s]+)(?: "[^"]*")?\)/g)) {
    const link = target as string;
    if (/^[a-z]+:/i.test(link)) continue;
    const [file = "", anchor] = link.split("#");
    const resolved = file === "" ? path : relative(ROOT, join(ROOT, dirname(path), decodeURI(file)));
    if (!existsSync(join(ROOT, resolved))) {
      broken.push(`${path}: ${link} (no file)`);
      continue;
    }
    if (anchor && resolved.endsWith(".md") && !headingSlugs(resolved).has(anchor))
      broken.push(`${path}: ${link} (no heading)`);
    if (anchor && !resolved.endsWith(".md") && statSync(join(ROOT, resolved)).isDirectory())
      broken.push(`${path}: ${link} (anchor on a folder)`);
  }
  return broken;
}

const pathOf = (route: string) => route.replace(/^(GET|POST) /, "").split(/[?#]/)[0] as string;
const isPlaceholder = (segment: string) => /^<.+>$/.test(segment) || /^[A-Z][A-Z_]*$/.test(segment);
const segments = (path: string) => path.split("/").filter((segment) => segment !== "");

const methodOf = (route: string) => /^(GET|POST) /.exec(route)?.[1] ?? "GET";

const REGISTERED = [
  ...CAPABILITIES.flatMap((capability) => [...capability.pages, ...capability.routes]),
  ...PAGE_PLUMBING.map((plumbing) => plumbing.route),
].map((route) => ({ method: methodOf(route), segments: segments(pathOf(route)) }));

const ROUTE_ROOTS = new Set(
  [
    ...REGISTERED.map((route) => route.segments[0]),
    ...Object.keys(MOVED_PAGES).map((page) => segments(page)[0]),
  ].filter((root) => root !== undefined),
);

function isRegistered(route: string): boolean {
  const method = methodOf(route);
  const named = segments(pathOf(route));
  if (named[0] === "p") named.splice(0, 2);
  if (named.length === 0) return false;
  return REGISTERED.some(
    (registered) =>
      registered.method === method &&
      registered.segments.length === named.length &&
      registered.segments.every(
        (segment, index) => segment === named[index] || isPlaceholder(segment) || isPlaceholder(named[index] as string),
      ),
  );
}

function unlistedRoutes(path: string): string[] {
  const unlisted: string[] = [];
  for (const [, code] of read(path).matchAll(/`([^`\n]+)`/g)) {
    const route = /^(?:(?:GET|POST) )?\/[^\s]*$/.exec(code as string)?.[0];
    if (!route) continue;
    const root = segments(pathOf(route))[0];
    if (root === undefined || !(root === "p" || ROUTE_ROOTS.has(root))) continue;
    if (!isRegistered(route)) unlisted.push(`${path}: ${route}`);
  }
  return unlisted;
}

test("the docs are found", () => {
  assert.ok(DOCS.includes("README.md") && DOCS.includes("docs/ci.md"), DOCS.join(", "));
});

test("every link in the docs resolves to a file and a heading", () => {
  assert.deepEqual(DOCS.flatMap(brokenLinks), []);
});

test("every dashboard route a doc names is in the capabilities registry", () => {
  assert.deepEqual(DOCS.flatMap(unlistedRoutes), []);
});
