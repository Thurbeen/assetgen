import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AREAS, CAPABILITIES, type Capability, PAGE_PLUMBING, POST_BODIES } from "../../core/src/capabilities.ts";
import { ROUTES } from "../src/api.ts";
import { COMMANDS, OPTIONS } from "../src/cli.ts";
import { PAGES } from "../src/server.ts";
import { RENTAL_ROUTES } from "../src/rental.ts";
import { startDashboard } from "./dashboard-server.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const source = (path: string) => readFileSync(join(ROOT, path), "utf8");
const lines = (path: string) => source(path).split("\n");
const methodOf = (line: string) => (/req\.method === "POST"/.test(line) ? "POST" : "GET");
const SUB_ROUTERS = ["/api/fleet/", "/api/settings/", "/api/onboarding/"];

const routeKey = (route: string) => route.split("?")[0]?.replace(/\/[A-Z][A-Z_]*$/, "/*") ?? route;

function servedRoutes(): Set<string> {
  const routes = new Set(Object.keys(ROUTES));
  for (const line of lines("dashboard/src/server.ts")) {
    for (const [, path] of line.matchAll(/\b(?:path|pathname) === "(\/[^"]+)"/g))
      routes.add(`${methodOf(line)} ${path}`);
    for (const [, prefix] of line.matchAll(/\b(?:path|pathname)\.startsWith\("(\/[^"]+\/)"\)/g))
      if (!SUB_ROUTERS.includes(prefix as string)) routes.add(`GET ${prefix}*`);
    for (const [, action] of line.matchAll(/\baction === "([^"]+)"/g))
      routes.add(`${methodOf(line)} /api/fleet/${action}`);
  }
  for (const [, action] of source("dashboard/src/orchestrate.ts").matchAll(/\baction === "([^"]+)"/g))
    routes.add(`POST /api/fleet/${action}`);
  for (const [, action] of source("dashboard/src/settings.ts").matchAll(/\baction === "([^"]+)"/g))
    routes.add(`POST /api/settings/${action}`);
  for (const route of RENTAL_ROUTES) routes.add(route);
  return routes;
}

function thurcastVerbs(): Set<string> {
  const verbs = new Set(Object.keys(COMMANDS));
  for (const [, verb] of source("src/thurcast/cli.py").matchAll(/\bassets\.add_parser\(\s*"([^"]+)"/g))
    verbs.add(`asset ${verb}`);
  for (const [, verb] of source("src/thurcast/cli.py").matchAll(/\bcommands\.add_parser\(\s*"([^"]+)"/g))
    if (verb !== "asset") verbs.add(verb as string);
  return verbs;
}

function coreVerbs(): Set<string> {
  const verbs = new Set<string>();
  for (const line of lines("core/src/cli.ts")) {
    const first = /process\.argv\[2\] === "([^"]+)"/.exec(line)?.[1] ?? /\bcommand === "([^"]+)"/.exec(line)?.[1];
    if (!first || ["project", "check"].includes(first)) continue;
    const second = /process\.argv\[3\] === "([^"]+)"/.exec(line)?.[1] ?? /\brest\[0\] === "([^"]+)"/.exec(line)?.[1];
    verbs.add(second ? `${first} ${second}` : first);
  }
  for (const [, check] of source("core/src/mesh/cli.ts").matchAll(/^\s+case "([^"]+)":/gm)) verbs.add(`check ${check}`);
  const wanted = /const wanted = \{([^}]*)\}/.exec(source("core/src/project/cli.ts"))?.[1] ?? "";
  for (const [, verb] of wanted.matchAll(/(\w+): \[/g)) verbs.add(`project ${verb}`);
  return verbs;
}

const literalWords = (command: string) => {
  const words = command.split(" ");
  const end = words.findIndex((word) => !/^[a-z][a-z0-9-]*$/.test(word));
  return end === -1 ? words : words.slice(0, end);
};

function verbOf(command: string, known: Set<string>): string | undefined {
  const [first = "", second] = literalWords(command);
  if (second && known.has(`${first} ${second}`)) return `${first} ${second}`;
  const hasVerbs = [...known].some((verb) => verb.startsWith(`${first} `));
  if (known.has(first) && (!second || !hasVerbs)) return first;
  return undefined;
}

function fitsUsage(command: string, verb: string, usage: string): boolean {
  const wanted = usage.split(" ").slice(verb.split(" ").length);
  const fewest = wanted.filter((word) => !word.startsWith("[")).length;
  const tokens = command.split(" ").slice(verb.split(" ").length);
  let given = 0;
  let optional = 0;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at] as string;
    const flag = /^\[?--([a-z-]+)/.exec(token)?.[1];
    if (flag) {
      if (!Object.hasOwn(OPTIONS, flag)) return false;
      while (token.startsWith("[") && !tokens[at]?.endsWith("]")) at++;
      if (!token.startsWith("[") && OPTIONS[flag as keyof typeof OPTIONS].type === "string") at++;
    } else if (token.startsWith("[")) optional++;
    else given++;
  }
  return given >= fewest && given + optional <= wanted.length;
}

const named = (pick: (entry: Capability) => string[]) =>
  CAPABILITIES.flatMap((entry) => pick(entry).map((value) => ({ id: entry.id, value })));

describe("the capabilities registry covers the tool", () => {
  const routes = servedRoutes();
  const listedRoutes = new Set([
    ...named((entry) => entry.routes).map(({ value }) => routeKey(value)),
    ...PAGE_PLUMBING.map((plumbing) => plumbing.route),
  ]);

  test("every dashboard route has an entry", () => {
    const missing = [...routes].filter((route) => !listedRoutes.has(routeKey(route)));
    assert.deepEqual(missing, [], "these routes have no capabilities entry");
  });

  test("every route an entry names is served", () => {
    const served = new Set([...routes].map(routeKey));
    const unknown = [
      ...named((entry) => entry.routes).filter(({ value }) => !served.has(routeKey(value))),
      ...PAGE_PLUMBING.filter(({ route }) => !served.has(route)).map(({ route }) => ({ id: "plumbing", value: route })),
    ];
    assert.deepEqual(unknown, [], "these entries name a route the dashboard does not serve");
  });

  for (const [cli, known, pick] of [
    ["thurcast", thurcastVerbs(), (entry: Capability) => entry.commands],
    ["core", coreVerbs(), (entry: Capability) => entry.core],
  ] as const) {
    test(`every ${cli} verb has an entry`, () => {
      const listed = new Set(named(pick).map(({ value }) => verbOf(value, known)));
      assert.deepEqual(
        [...known].filter((verb) => !listed.has(verb)),
        [],
        `these ${cli} verbs have no capabilities entry`,
      );
    });

    test(`every ${cli} command an entry names exists`, () => {
      assert.deepEqual(
        named(pick).filter(({ value }) => !verbOf(value, known)),
        [],
        `these entries name a ${cli} verb that does not exist`,
      );
    });
  }

  test("every thurcast command an entry names fits that command's usage and flags", () => {
    const known = new Set(Object.keys(COMMANDS));
    const wrong = named((entry) => entry.commands).filter(({ value }) => {
      const verb = verbOf(value, known);
      const command = verb ? COMMANDS[verb] : undefined;
      return verb && command && !fitsUsage(value, verb, command.usage);
    });
    assert.deepEqual(wrong, [], "these entries do not fit their command's usage");
    assert.equal(fitsUsage("gate pick ASSET", "gate pick", "gate pick ASSET ROUND DESIGN"), false);
    assert.equal(fitsUsage("batch stop BATCH --why TEXT", "batch stop", "batch stop BATCH"), false);
  });

  test("every page an entry links to exists", () => {
    const unknown = named((entry) => entry.pages).filter(({ value }) => !PAGES.includes(value.split("?")[0] as string));
    assert.deepEqual(unknown, [], "these entries link to a page the dashboard does not serve");
  });

  test("every page the dashboard serves has an entry", () => {
    const listed = new Set(CAPABILITIES.flatMap((entry) => entry.pages));
    assert.deepEqual(
      PAGES.filter((page) => !listed.has(page)),
      [],
      "these pages have no entry",
    );
  });

  test("every entry has an area, a unique id, a page or a door, and a plain line", () => {
    assert.equal(new Set(CAPABILITIES.map((entry) => entry.id)).size, CAPABILITIES.length);
    for (const entry of CAPABILITIES) {
      assert.ok(AREAS.includes(entry.area), `${entry.id}: area ${entry.area}`);
      assert.match(entry.does, /^[A-Z].{8,}[^.]$/, `${entry.id}: does`);
      assert.ok(entry.pages.length + entry.commands.length + entry.core.length + entry.routes.length > 0, entry.id);
    }
    for (const area of AREAS)
      assert.ok(
        CAPABILITIES.some((entry) => entry.area === area),
        `area ${area} has no capability`,
      );
  });

  test("every POST route an entry names shows the body it takes, as JSON", () => {
    const posts = new Set(
      named((entry) => entry.routes).flatMap(({ value }) => (value.startsWith("POST ") ? [value] : [])),
    );
    assert.deepEqual(
      [...posts].filter((route) => !(route in POST_BODIES)),
      [],
      "these POST routes have no body shape",
    );
    assert.deepEqual(
      Object.keys(POST_BODIES).filter((route) => !posts.has(route)),
      [],
      "these body shapes name no listed route",
    );
    for (const [route, body] of Object.entries(POST_BODIES)) assert.doesNotThrow(() => JSON.parse(body), route);
  });

  test("the checks catch an unlisted route and a made-up verb", () => {
    assert.ok(!listedRoutes.has("POST /api/made-up"));
    assert.equal(verbOf("pipeline bogus FILE", coreVerbs()), undefined);
    assert.equal(verbOf("bogus", thurcastVerbs()), undefined);
  });
});

describe("one table answers the page, the command line and the API", () => {
  let root: string;
  let config: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "thurcast-capabilities-"));
    config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({ title: "Fixture", projects: [{ id: "orchard", name: "Orchard", store: root }] }),
    );
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const cli = (script: string, ...args: string[]) => {
    const done = spawnSync(process.execPath, [join(ROOT, script), ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: root },
    });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout) as { capabilities: Capability[] };
  };

  test("thurcast capabilities --json prints the registry", () => {
    const printed = cli("dashboard/src/launch.mjs", "capabilities", "--json", "--config", config);
    assert.deepEqual(printed.capabilities, CAPABILITIES);
  });

  test("node core/src/cli.ts capabilities --json prints the registry without a store", () => {
    assert.deepEqual(cli("core/src/cli.ts", "capabilities", "--json").capabilities, CAPABILITIES);
  });

  test("GET /api/capabilities serves the registry", async () => {
    const { server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    });
    try {
      const answer = await fetch(`${base}/p/orchard/api/capabilities`);
      assert.equal(answer.status, 200);
      assert.deepEqual(((await answer.json()) as { capabilities: Capability[] }).capabilities, CAPABILITIES);
    } finally {
      server.kill();
    }
  });
});
