import { provenanceOf } from "./provenance.ts";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { PERSONAL_WRITES, ROUTES, type Scope, summary } from "./api.ts";
import { AGENT_TASK_HEADER } from "../../core/src/capabilities.ts";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { projectsConfigFile, rootHolding } from "../../core/src/bulk.ts";
import { envVar } from "../../core/src/compat.ts";
import {
  appOnly,
  type Config,
  configPath,
  controlOf,
  letsSomeoneIn,
  type Dashboard,
  DEFAULT_TITLE,
  type FleetControl,
  loadDashboard,
} from "./config.ts";
import { agentAccess, agentTaskKind, fleetTasks } from "./fleet.ts";
import { home } from "./home.ts";
import { audit, caller, fleetAction, headerOf, isTaskName, mayType, templates } from "./orchestrate.ts";
import { MAX_REFERENCE_BYTES, tooLarge } from "../../core/src/references/images.ts";
import { referenceFile } from "../../core/src/references/library.ts";
import { stopTerminals, terminal, terminalInput } from "./terminal.ts";
import { monitor } from "./monitor.ts";
import { detect, saveProgress } from "./onboarding.ts";
import { watchDevice } from "./device.ts";
import { paletteState, recordProposal } from "./palette.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import { defaultPipelineState } from "./pipeline.ts";
import { findings, Refused, recordDecision, reviewState } from "./review.ts";
import { settingsAction } from "./settings.ts";
import { takeRunStarter } from "../../core/src/run-starter.ts";
import { startRun } from "./runs.ts";
import { bulkReviewsWritten } from "./bulk-review.ts";
import { thumbnail } from "./thumbnail.ts";
import { gzippedSteps, steps, storeFile, workflow, workflowGraph } from "./steps.ts";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
export const MOVED_PAGES: Record<string, string> = {
  "/": "/pipeline",
  "/start": "/pipeline",
  "/home": "/pipeline",
  "/workflow": "/pipeline",
  "/gallery": "/assets",
  "/review/waiting": "/assets?filter=waiting",
  "/review/approved": "/assets?filter=approved",
  "/review/all": "/assets?filter=all",
  "/runs": "/activity#runs",
  "/monitor": "/activity?tab=machine#gpu",
  "/monitor/qa": "/activity?tab=qa",
  "/overview": "/activity?tab=machine#gpu",
  "/fleet": "/agents",
  "/capabilities": "/agents?tab=capabilities",
  "/settings/step-kinds": "/settings/pipeline?tab=fields#fields-step-kinds",
  "/settings/compute": "/settings/pipeline?tab=fields#fields-compute",
  "/settings/gates": "/settings/pipeline?tab=fields#fields-gates",
  "/settings/storage": "/settings/pipeline?tab=fields#fields-storage",
  "/settings/limits": "/settings/pipeline?tab=fields#fields-limits",
};
export const PAGES = [
  "/ideas",
  "/pipeline",
  "/review",
  "/assets",
  "/agents",
  "/activity",
  "/settings",
  "/settings/pipeline",
  "/settings/rental",
  "/settings/projects",
  "/settings/agents",
  "/settings/style",
];

function movedTo(projectId: string, page: string, search: URLSearchParams): string {
  const [address, section] = page.split("#");
  const [path, query] = (address as string).split("?");
  const params = new URLSearchParams(query);
  const fixed = new Set(params.keys());
  for (const [key, value] of search) if (!fixed.has(key)) params.append(key, value);
  return `/p/${projectId}${path}${params.size ? `?${params}` : ""}${section ? `#${section}` : ""}`;
}

const STATIC: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".woff2": "font/woff2",
};
const PUSH_INTERVAL_MS = 5000;
const MAX_BODY_BYTES = 65536;
const MAX_TERMINAL_INPUT_BYTES = 1 << 20;

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

const sendJson = (res: ServerResponse, status: number, data: unknown) =>
  send(res, status, "application/json; charset=utf-8", JSON.stringify(data));

const acceptsGzip = (req: IncomingMessage) => /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));

export function webManifest(dashboard: Dashboard) {
  const themeColour = readFileSync(join(DIST, "index.html"), "utf8").match(/name="theme-color" content="([^"]+)"/)?.[1];
  return {
    name: dashboard.title,
    short_name: dashboard.title,
    start_url: "/",
    display: "standalone",
    background_color: themeColour,
    theme_color: themeColour,
    icons: [
      { src: "/192x192.png", sizes: "192x192", type: "image/png" },
      { src: "/512x512.png", sizes: "512x512", type: "image/png" },
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
    ],
  };
}

async function homePage(dashboard: Dashboard, config: Config) {
  const report = steps(config);
  const flow = workflow(config);
  return home({
    projectId: config.id,
    projects: dashboard.projects.map((project) => ({ id: project.id, title: project.name })),
    assets: report.assets,
    rentalsEnabled: report.rentals.enabled,
    gates: flow.gates,
    positions: flow.assets,
    fleet: await fleetTasks(config),
  });
}

function storeImage(config: Config, relativePath: string): string | undefined {
  const root = realpathSync(rootHolding(config.store, relativePath));
  const path = resolve(root, relativePath);
  const inStore =
    extname(path) === ".png" &&
    path.startsWith(root + sep) &&
    existsSync(path) &&
    statSync(path).isFile() &&
    realpathSync(path).startsWith(root + sep);
  return inStore ? path : undefined;
}

function sendImage(config: Config, res: ServerResponse, relativePath: string) {
  const path = storeImage(config, relativePath);
  if (!path) return send(res, 404, "text/plain", "not found");
  send(res, 200, "image/png", readFileSync(path), { "Cache-Control": "max-age=300" });
}

const THUMBNAIL_WIDTHS = [160, 320, 640];
const THUMBNAILS_KEPT = 4000;
const THUMBNAIL_MAX_AGE_S = 86400;
const thumbnails = new Map<string, Buffer>();

function sendThumbnail(config: Config, res: ServerResponse, relativePath: string, width: number) {
  if (!THUMBNAIL_WIDTHS.includes(width))
    return send(res, 400, "text/plain", `w must be one of ${THUMBNAIL_WIDTHS.join(", ")}`);
  const path = storeImage(config, relativePath);
  if (!path) return send(res, 404, "text/plain", "not found");
  const key = `${path}|${statSync(path).mtimeMs}|${width}`;
  const original = thumbnails.has(key) ? undefined : readFileSync(path);
  const small = thumbnails.get(key) ?? thumbnail(original as Buffer, width);
  thumbnails.delete(key);
  if (small !== original) thumbnails.set(key, small);
  if (thumbnails.size > THUMBNAILS_KEPT) thumbnails.delete(thumbnails.keys().next().value as string);
  send(res, 200, "image/png", small, { "Cache-Control": `max-age=${THUMBNAIL_MAX_AGE_S}` });
}

function sharedSnapshot(dashboard: Dashboard, config: Config, device: () => unknown) {
  let cached: { at: number; data: string } | undefined;
  return () => {
    if (!cached || Date.now() - cached.at >= PUSH_INTERVAL_MS - 100) {
      cached = {
        at: Date.now(),
        data: JSON.stringify({
          summary: summary(dashboard, config),
          monitor: monitor(config),
          device: device(),
          pipelineVersion: pipelineOf(config.store, config.project).version,
        }),
      };
    }
    return cached.data;
  };
}

const openStreams = new Set<ServerResponse>();
let stopping = false;

function opensStream(res: ServerResponse) {
  if (stopping) {
    send(res, 503, "text/plain", "the dashboard is restarting", { Connection: "close" });
    return false;
  }
  openStreams.add(res);
  res.on("close", () => openStreams.delete(res));
  return true;
}

function events(snapshot: () => string, req: IncomingMessage, res: ServerResponse) {
  if (!opensStream(res)) return;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  let last = "";
  const push = () => {
    let data: string;
    try {
      data = snapshot();
    } catch (error) {
      console.error(error);
      res.write(": error\n\n");
      return;
    }
    const digest = createHash("sha1")
      .update(data.replace(/"at":\d+/, ""))
      .digest("hex");
    if (digest !== last) {
      last = digest;
      res.write(`event: update\ndata: ${data}\n\n`);
    } else {
      res.write(": idle\n\n");
    }
  };
  push();
  const timer = setInterval(push, PUSH_INTERVAL_MS);
  req.on("close", () => clearInterval(timer));
}

async function readBytes(
  req: IncomingMessage,
  limit: number,
  tooMuch = new Refused(413, "request too large"),
): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw tooMuch;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const readBody = async (req: IncomingMessage, limit = MAX_BODY_BYTES) => (await readBytes(req, limit)).toString("utf8");

function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const OUTSIDE_THE_PAGE = "an agent outside the dashboard page";

function agentTaskOf(req: IncomingMessage): string | undefined {
  const named = headerOf(req, AGENT_TASK_HEADER);
  if (typeof named === "string" && named) return `Fleet Task ${named}`;
  const fromThePage = req.headers.origin !== undefined && sameOrigin(req.headers.origin, req.headers.host);
  return fromThePage ? undefined : OUTSIDE_THE_PAGE;
}

async function answer(res: ServerResponse, run: () => unknown) {
  try {
    sendJson(res, 200, await run());
  } catch (error) {
    if (error instanceof Refused) return sendJson(res, error.status, { error: error.message });
    throw error;
  }
}

async function answerPost(req: IncomingMessage, res: ServerResponse, record: () => Promise<unknown>) {
  if (!sameOrigin(req.headers.origin, req.headers.host))
    return sendJson(res, 403, { error: "cross-origin request refused" });
  try {
    sendJson(res, 200, await record());
  } catch (error) {
    if (error instanceof Refused) return sendJson(res, error.status, { error: error.message, ...error.details });
    if (error instanceof SyntaxError) return sendJson(res, 400, { error: "invalid JSON" });
    throw error;
  }
}

const postJson = (
  req: IncomingMessage,
  res: ServerResponse,
  record: (body: unknown) => Promise<unknown>,
  limit = MAX_BODY_BYTES,
) =>
  answerPost(req, res, async () => {
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new Refused(415, "send JSON");
    return record(JSON.parse(await readBody(req, limit)));
  });

const MOST_BYTES_DISCARDED = 10 * MAX_REFERENCE_BYTES;

async function discarded(req: IncomingMessage) {
  req.resume();
  await once(req, "end");
}

function refusedAsTooLarge(size?: number) {
  const { message, details } = tooLarge(size);
  return new Refused(413, message, details);
}

async function uploadedBytes(req: IncomingMessage, res: ServerResponse): Promise<Uint8Array> {
  const size = Number(req.headers["content-length"]);
  if (size > MAX_REFERENCE_BYTES) {
    res.setHeader("Connection", "close");
    if (size <= MOST_BYTES_DISCARDED) await discarded(req);
    throw refusedAsTooLarge(size);
  }
  return new Uint8Array(await readBytes(req, MAX_REFERENCE_BYTES, refusedAsTooLarge()));
}

function describedIn(query: URLSearchParams) {
  const words = ["title", "group", "note", "source"].filter((name) => query.has(name));
  return {
    ...Object.fromEntries(words.map((name) => [name, query.get(name)])),
    ...(query.has("tag") ? { tags: query.getAll("tag") } : {}),
    ...(query.has("take") ? { takes: query.getAll("take") } : {}),
  };
}

async function fleetRoute(config: Config, action: string, url: URL, req: IncomingMessage, res: ServerResponse) {
  const control = config.fleet?.control;
  const switchedOn = action.startsWith("terminal") ? control?.terminal : control?.orchestration;
  if (!control || !switchedOn) return send(res, 404, "text/plain", "not found");
  if (headerOf(req, "x-thurcast-fleet") !== "1")
    return sendJson(res, 403, { error: "a Fleet request must come from the dashboard page" });
  const who = caller(req, control);
  if (!who)
    return sendJson(res, 401, {
      error: "an allowed tailnet login, the dashboard secret or the desktop app's launch token is needed",
    });
  if (req.method === "GET" && action === "templates") return sendJson(res, 200, templates(config));
  if (req.method === "GET" && action === "terminal") {
    const task = url.searchParams.get("task");
    if (!isTaskName(task)) return sendJson(res, 400, { error: "task is not a valid name" });
    const kind = await agentTaskKind(config, task);
    if (!kind) return sendJson(res, 404, { error: `${task} is not one of this project's Tasks` });
    if (!opensStream(res)) return;
    return await terminal(config, task, who, mayType(who, control), req, res);
  }
  if (req.method === "POST" && action === "terminal/input")
    return await postJson(req, res, (body) => terminalInput(body, who), MAX_TERMINAL_INPUT_BYTES);
  if (req.method === "POST") return await postJson(req, res, (body) => fleetAction(config, who, action, body));
  return send(res, 405, "text/plain", "method not allowed");
}

type PersonAction = (
  control: FleetControl,
  who: string,
  body: unknown,
  agentTask: string | undefined,
) => Promise<unknown>;

function personOf(what: string, control: FleetControl | undefined, req: IncomingMessage, res: ServerResponse) {
  if (headerOf(req, "x-thurcast-fleet") !== "1") {
    sendJson(res, 403, { error: `a ${what} request must come from the dashboard page` });
    return undefined;
  }
  if (!control || !letsSomeoneIn(control)) {
    sendJson(res, 403, { error: `${what} needs fleet.access in the dashboard config` });
    return undefined;
  }
  const who = caller(req, control);
  if (who) return { control, who };
  sendJson(res, 401, {
    error: "an allowed tailnet login or the dashboard secret is needed",
    code: "secret-required",
  });
  return undefined;
}

async function personRoute(
  what: string,
  control: FleetControl | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  act: PersonAction,
) {
  if (req.method !== "POST") return send(res, 405, "text/plain", "method not allowed");
  const person = personOf(what, control, req, res);
  if (!person) return;
  await postJson(req, res, async (body) => act(person.control, person.who, body, agentTaskOf(req)));
}

const NAMING_FIELDS = ["id", "version", "decision", "from", "to", "state", "pinned"];

function namedIn({ agentTask }: Scope, body: unknown): string[] {
  const fields = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const named = NAMING_FIELDS.filter((name) => name in fields).map((name) => `${name}=${JSON.stringify(fields[name])}`);
  return [...(agentTask ? [agentTask] : []), ...named.map((word) => word.slice(0, 200))];
}

type PersonalWrite = keyof typeof PERSONAL_WRITES;
const isPersonalWrite = (route: string): route is PersonalWrite => Object.hasOwn(PERSONAL_WRITES, route);

async function personalWrite(route: PersonalWrite, scope: Scope, url: URL, req: IncomingMessage, res: ServerResponse) {
  const person = personOf("Library", controlOf(scope.config), req, res);
  if (!person) return;
  const write = async (body: unknown) => {
    const record = (code: number) => audit(person.control, person.who, route, namedIn(scope, body), code);
    try {
      const result = await ROUTES[route](scope, body);
      record(0);
      return result;
    } catch (error) {
      record(1);
      throw error;
    }
  };
  if (route !== "POST /api/references/upload") return await postJson(req, res, write);
  await answerPost(req, res, async () =>
    write({ ...describedIn(url.searchParams), bytes: await uploadedBytes(req, res) }),
  );
}

function sendReference(config: Config, res: ServerResponse, path: string) {
  const [id = "", name = ""] = path.split("/");
  const file = referenceFile(config.store, id, name);
  if (!file || !existsSync(file.path)) return send(res, 404, "text/plain", "not found");
  send(res, 200, file.type, readFileSync(file.path), {
    "Cache-Control": "private, max-age=86400",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  });
}

const settingsRoute = (
  dashboard: Dashboard,
  config: Config,
  action: string,
  req: IncomingMessage,
  res: ServerResponse,
) =>
  personRoute("Settings", config.fleet?.control, req, res, (control, who, body, agentTask) =>
    settingsAction(dashboard, config, control, who, action, body, process.env, agentTask),
  );

const SHUTDOWN_GRACE_MS = 10_000;

function stopGracefully(server: Server) {
  stopping = true;
  server.close(() => process.exit(0));
  stopTerminals();
  server.closeIdleConnections();
  for (const res of openStreams) res.end();
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, SHUTDOWN_GRACE_MS).unref();
}

const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];

export function hostNames(host: string, extra: string[]): Set<string> {
  const bracketed = (name: string) => (name.includes(":") && !name.startsWith("[") ? `[${name}]` : name);
  const canonical = (name: string) => {
    try {
      return new URL(`http://${bracketed(name)}`).hostname;
    } catch {
      return name.toLowerCase();
    }
  };
  return new Set([host, ...extra, ...LOOPBACK_NAMES].map(canonical));
}

function addressedHere(hostHeader: string | undefined, names: Set<string>, port: number): boolean {
  try {
    const url = new URL(`http://${hostHeader ?? ""}`);
    return names.has(url.hostname) && Number(url.port || 80) === port;
  } catch {
    return false;
  }
}

function sendStatic(res: ServerResponse, path: string): boolean {
  const file = path.slice(1);
  if (!/^[\w.-]+$/.test(file) || !STATIC[extname(file)] || !existsSync(join(DIST, file))) return false;
  send(res, 200, STATIC[extname(file)] as string, readFileSync(join(DIST, file)));
  return true;
}

async function onboardingRoute(
  dashboard: Dashboard | undefined,
  configFile: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  created: () => void,
) {
  if (path === "/welcome") {
    if (req.method !== "GET") return send(res, 405, "text/plain", "method not allowed");
    return send(res, 200, "text/html; charset=utf-8", readFileSync(join(DIST, "welcome.html")));
  }
  const control = dashboard?.projects[0]?.fleet?.control ?? appOnly(process.env);
  if (!caller(req, control))
    return sendJson(res, 401, {
      error: "the desktop app's launch token, an allowed tailnet login or the dashboard secret is needed",
    });
  if (headerOf(req, "x-thurcast-fleet") !== "1")
    return sendJson(res, 403, { error: "an onboarding request must come from the dashboard page" });
  const title = dashboard?.title ?? DEFAULT_TITLE;
  if (req.method === "GET" && path === "/api/onboarding")
    return sendJson(res, 200, {
      ...(await detect(title, configFile, process.env)),
      hasProject: dashboard !== undefined,
    });
  if (req.method === "POST" && path === "/api/onboarding/progress")
    return await postJson(req, res, async (body) => saveProgress(configFile, body));
  if (req.method === "POST" && path === "/api/onboarding/project")
    return await postJson(req, res, async (body) => {
      const project = ROUTES["POST /api/onboarding/project"](
        { configFile, env: process.env, running: dashboard !== undefined },
        body,
      );
      created();
      return project;
    });
  return send(res, 404, "text/plain", "not found");
}

export function serve(load: () => Dashboard | undefined, configFile: string, names: Set<string>, port: number) {
  let dashboard = load();
  let projects = dashboard && handler(dashboard, names, port);
  const reload = () => {
    dashboard = load();
    projects = dashboard && handler(dashboard, names, port);
  };
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (!addressedHere(req.headers.host, names, port))
      return send(res, 421, "text/plain", "unknown host name: add it with --allowed-host");
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    try {
      if (pathname === "/welcome" || pathname === "/api/onboarding" || pathname.startsWith("/api/onboarding/"))
        return await onboardingRoute(dashboard, configFile, pathname, req, res, reload);
      if (projects) return await projects(req, res);
      if (pathname === "/api/pipeline" && req.method === "GET") return sendJson(res, 200, defaultPipelineState());
      if (pathname === "/") return send(res, 302, "text/plain", "moved", { Location: "/welcome" });
      if (req.method === "GET" && sendStatic(res, pathname)) return;
      send(res, 404, "text/plain", "no project yet: create one at /welcome");
    } catch (error) {
      console.error(error);
      if (!res.headersSent) send(res, 500, "text/plain", "internal error");
    }
  };
}

const PROJECT_PATH = /^\/p\/([^/]+)(\/.*)?$/;

export function handler(dashboard: Dashboard, names: Set<string>, port: number) {
  const first = dashboard.projects[0] as Config;
  const device = watchDevice(first);
  const snapshots = new Map(
    dashboard.projects.map((project) => [project.id, sharedSnapshot(dashboard, project, device)]),
  );
  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!addressedHere(req.headers.host, names, port))
      return send(res, 421, "text/plain", "unknown host name: add it with --allowed-host");
    const scoped = PROJECT_PATH.exec(url.pathname);
    const config = scoped ? dashboard.projects.find((project) => project.id === scoped[1]) : first;
    if (!config) return send(res, 404, "text/plain", "no such project");
    const path = scoped ? (scoped[2] ?? "/") : url.pathname;
    const snapshot = snapshots.get(config.id) as () => string;
    const scope: Scope = { dashboard, config, env: process.env, agentTask: agentTaskOf(req) };
    try {
      if (req.method === "GET" && path === "/api/projects")
        return await answer(res, () => ROUTES["GET /api/projects"](scope));
      const moved = MOVED_PAGES[path];
      if (req.method === "GET" && (moved || (!scoped && PAGES.includes(path))))
        return send(res, 302, "text/plain", "moved", { Location: movedTo(config.id, moved ?? path, url.searchParams) });
      if (path.startsWith("/api/fleet/"))
        return await fleetRoute(config, path.slice("/api/fleet/".length), url, req, res);
      if (req.method === "GET" && path === "/api/settings/rental")
        return await answer(res, () => ROUTES["GET /api/settings/rental"](scope));
      if (path.startsWith("/api/settings/"))
        return await settingsRoute(dashboard, config, path.slice("/api/settings/".length), req, res);
      if (req.method === "POST" && path === "/api/runs/start")
        return await personRoute("Start a run", controlOf(config), req, res, (control, who, body, agentTask) =>
          startRun(dashboard, config, control, who, body, agentTask),
        );
      const route = `${req.method} ${path}`;
      if (isPersonalWrite(route)) return await personalWrite(route, scope, url, req, res);
      if (!config.fleet && path === "/api/fleet") return send(res, 404, "text/plain", "not found");
      if (req.method === "POST" && path === "/api/decisions")
        return await postJson(req, res, (body) => recordDecision(config, body));
      if (req.method === "POST" && path === "/api/stage-reviews")
        return await postJson(req, res, async (body) => ROUTES["POST /api/stage-reviews"](scope, body));
      if (req.method === "POST" && path === "/api/stage-reviews/bulk")
        return await postJson(req, res, async (body) => ROUTES["POST /api/stage-reviews/bulk"](scope, body));
      if (req.method === "POST" && path === "/api/stage-reviews/bulk/estimate")
        return await postJson(req, res, async (body) => ROUTES["POST /api/stage-reviews/bulk/estimate"](scope, body));
      if (req.method === "POST" && path === "/api/designs/pick")
        return await postJson(req, res, async (body) => ROUTES["POST /api/designs/pick"](scope, body));
      if (req.method === "POST" && path === "/api/stages/rerun")
        return await postJson(req, res, async (body) => ROUTES["POST /api/stages/rerun"](scope, body));
      if (req.method === "POST" && path === "/api/stages/only")
        return await postJson(req, res, async (body) => ROUTES["POST /api/stages/only"](scope, body));
      if (req.method === "POST" && path === "/api/batches/stop-after")
        return await postJson(req, res, async (body) => ROUTES["POST /api/batches/stop-after"](scope, body));
      if (req.method === "POST" && path === "/api/runs/stop-waiting")
        return await postJson(req, res, async () => ROUTES["POST /api/runs/stop-waiting"](scope));
      if (req.method === "POST" && path === "/api/batches/resume")
        return await postJson(req, res, async (body) => ROUTES["POST /api/batches/resume"](scope, body));
      if (req.method === "POST" && path === "/api/pipeline/check")
        return await postJson(req, res, async (body) => ROUTES["POST /api/pipeline/check"](scope, body));
      if (req.method === "POST" && path === "/api/pipeline")
        return await postJson(req, res, async (body) => ROUTES["POST /api/pipeline"](scope, body));
      if (req.method === "POST" && path === "/api/palette/proposals")
        return await postJson(req, res, (body) => recordProposal(config, body));
      if (req.method !== "GET") return send(res, 405, "text/plain", "method not allowed");
      if (PAGES.includes(path))
        return send(res, 200, "text/html; charset=utf-8", readFileSync(join(DIST, "index.html")));
      if (path === "/manifest.webmanifest")
        return send(res, 200, "application/manifest+json; charset=utf-8", JSON.stringify(webManifest(dashboard)));
      if (path === "/api/settings") return await answer(res, () => ROUTES["GET /api/settings"](scope));
      if (path === "/api/capabilities") return await answer(res, () => ROUTES["GET /api/capabilities"]());
      if (path === "/api/references") return await answer(res, () => ROUTES["GET /api/references"](scope));
      if (path === "/api/direction") return await answer(res, () => ROUTES["GET /api/direction"](scope));
      if (path === "/api/direction/draft") return await answer(res, () => ROUTES["GET /api/direction/draft"](scope));
      if (path.startsWith("/reference/")) return sendReference(config, res, path.slice(11));
      if (path === "/api/start") return await answer(res, () => ROUTES["GET /api/start"](scope));
      if (path === "/api/summary") return await answer(res, () => ROUTES["GET /api/summary"](scope));
      if (path === "/api/inbox") {
        if (url.searchParams.has("settled")) await bulkReviewsWritten(config);
        return await answer(res, () => ROUTES["GET /api/inbox"](scope));
      }
      if (path === "/api/status") return await answer(res, () => ROUTES["GET /api/status"](scope));
      if (path === "/api/monitor") return sendJson(res, 200, monitor(config));
      if (path === "/api/findings") return sendJson(res, 200, findings(config));
      if (path === "/api/review") return sendJson(res, 200, reviewState(config));
      if (path === "/api/device")
        return config.device ? sendJson(res, 200, device()) : send(res, 404, "text/plain", "not found");
      if (path === "/api/palette") return sendJson(res, 200, paletteState(config));
      if (path === "/api/home") return sendJson(res, 200, await homePage(dashboard, config));
      if (path === "/api/fleet")
        return sendJson(res, 200, { ...(await fleetTasks(config)), access: agentAccess(config) });
      if (path === "/events") return events(snapshot, req, res);
      if (path === "/api/asset")
        return await answer(res, () => ROUTES["GET /api/asset"](scope, Object.fromEntries(url.searchParams)));
      if (path === "/api/proposals") return await answer(res, () => ROUTES["GET /api/proposals"](scope));
      if (path === "/api/asset/origin")
        return await answer(res, () => ROUTES["GET /api/asset/origin"](scope, Object.fromEntries(url.searchParams)));
      if (path === "/api/steps")
        return acceptsGzip(req)
          ? send(res, 200, "application/json; charset=utf-8", gzippedSteps(config), {
              "Content-Encoding": "gzip",
              Vary: "Accept-Encoding",
            })
          : await answer(res, () => ROUTES["GET /api/steps"](scope));
      if (path === "/api/estimate")
        return await answer(res, () => ROUTES["GET /api/estimate"](scope, Object.fromEntries(url.searchParams)));
      if (path === "/api/stages/rerun")
        return await answer(res, () => ROUTES["GET /api/stages/rerun"](scope, Object.fromEntries(url.searchParams)));
      if (path === "/api/workflow/graph") return sendJson(res, 200, await workflowGraph(config));
      if (path === "/api/workflow") return await answer(res, () => ROUTES["GET /api/workflow"](scope));
      if (path === "/api/pipeline") return await answer(res, () => ROUTES["GET /api/pipeline"](scope));
      if (path === "/api/board") return await answer(res, () => ROUTES["GET /api/board"](scope));
      if (path === "/api/paths") return await answer(res, () => ROUTES["GET /api/paths"](scope));
      if (path === "/api/provenance") {
        const found = provenanceOf(config.store, url.searchParams.get("path") ?? "");
        return found ? sendJson(res, 200, found) : send(res, 404, "text/plain", "not found");
      }
      if (path.startsWith("/file/")) {
        const file = storeFile(config, decodeURIComponent(path.slice(6)));
        return file
          ? send(res, 200, file.type, readFileSync(file.path), { "Cache-Control": "max-age=60" })
          : send(res, 404, "text/plain", "not found");
      }
      if (path.startsWith("/img/")) return sendImage(config, res, decodeURIComponent(path.slice(5)));
      if (path.startsWith("/thumb/"))
        return sendThumbnail(config, res, decodeURIComponent(path.slice(7)), Number(url.searchParams.get("w")));
      if (sendStatic(res, path)) return;
      send(res, 404, "text/plain", "not found");
    } catch (error) {
      console.error(error);
      if (!res.headersSent) send(res, 500, "text/plain", "internal error");
    }
  };
}

if (import.meta.main) {
  takeRunStarter(process.env);
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      store: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8780" },
      "allowed-host": { type: "string", multiple: true, default: [] },
      "reuse-port": { type: "boolean", default: false },
    },
  });
  const configFile = configPath(values.config) ?? projectsConfigFile(process.env);
  const load = () =>
    existsSync(configFile) || values.store || envVar(process.env, "STORE")
      ? loadDashboard(configPath(values.config), values.store)
      : undefined;
  const names = hostNames(values.host, values["allowed-host"]);
  const server = createServer();
  server.listen({ port: Number(values.port), host: values.host, reusePort: values["reuse-port"] }, () => {
    const { port } = server.address() as AddressInfo;
    server.on("request", serve(load, configFile, names, port));
    console.log(`thurcast dashboard on http://${values.host}:${port}/`);
  });
  process.once("SIGTERM", () => stopGracefully(server));
  if (envVar(process.env, "APP_TOKEN")) process.stdin.once("close", () => stopGracefully(server)).resume();
}
