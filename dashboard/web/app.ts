import { ICONS, type IconKey } from "./icons.ts";

type Counts = { toReview: number; approved: number; commented: number; waitingQa: number; openFindings: number };
type Summary = { title: string; kinds: Record<string, string>; fleet: boolean; palette: boolean; device: boolean; counts: Counts };
type Device = {
  pending?: boolean;
  cpu: { overall: number; cores: number[]; temperature?: number };
  memory: { total: number; used: number; swapTotal: number; swapUsed: number };
  disk?: { path: string; total: number; free: number };
  uptime: number;
  gpu: { available: boolean; reason?: string; name?: string; utilisation?: number; memoryUsed?: number; memoryTotal?: number; temperature?: number; power?: number; powerLimit?: number; busy: boolean; users: { pid: number; command: string }[] };
  history: { cpu: number[]; memory: number[]; gpu: (number | null)[]; vram: (number | null)[] };
};
type Swatch = { role: string; name: string; hex: string };
type AccentSpread = { name: string; hex: string; count: number; byKind: Record<string, number>; assets: { asset: string; kind: string; source: string; round?: string; image?: string }[] };
type Change = { op: string; role?: string; name?: string; hex?: string; rename?: string; asset?: string; kind?: string; accent?: string; text?: string };
type Proposal = { id: string; at: string; status: string; note: string; changes: Change[]; notified?: Record<string, boolean> };
type PaletteState = { configured: boolean; canPropose: boolean; colours: Swatch[]; accents: AccentSpread[]; proposals: Proposal[]; error?: string };
type Image = { path: string; asset: string; round: string; view: string; mtime: number };
type QueueRow = { name: string; state: "done" | "running" | "queued"; expected: number; present: number };
type Monitor = {
  at: number;
  coverage: { total: number; covered: number; partial: number; missing: number; byKind: Record<string, Record<string, number>> };
  pipeline: { current?: string; currentProgress?: { expected: number; present: number }; source: string; rows: QueueRow[]; remaining: number };
  gpu: { busy: boolean; users: { pid: number; command: string }[]; detail: string };
  throughput: { hourly: number[]; lastHour: number; total: number };
  latest: Image[];
};
type Finding = {
  id: string; asset: string; kind?: string; view?: string; round?: string; severity?: string; status?: string; pass?: number;
  what?: string; fix?: string; open: boolean; image?: string;
  redraw?: { round: string; prompt?: string; promptSource?: string; image?: string };
};
type Decision = { asset: string; round: string; views: string[]; decision: "approved" | "comment"; comment: string; view_comments: Record<string, string>; at: string; notified?: Record<string, boolean> };
type ReviewItem = { asset: string; kind?: string; round: string; views: Record<string, { round: string; path: string; new?: boolean }>; newest: number; last?: Decision; history: Decision[] };
type Review = { toReview: ReviewItem[]; approved: ReviewItem[]; commented: ReviewItem[]; openFindings: ReviewItem[]; waitingQa: ReviewItem[]; error?: string };
type FleetTask = {
  name: string; phase: string; request: string; questions: string[]; paused: boolean; needsAttention: boolean;
  result?: { outcome: string; generation: number; summary: string }; changes: string[];
};
type Pending = { asset: string; round: string; body: Record<string, unknown>; timer: number; label: string };

const UNDO_MS = 10_000;
const FINDINGS_PAGE = 40;
const KIND_STYLES = ["character", "creature", "armor", "weapon", "prop", "tile", "icon", "item", "vfx", "surface", "ui", "brand"] as const;
const VIEWS = ["front", "back", "left", "right", "top"];

const state = {
  summary: undefined as Summary | undefined,
  monitor: undefined as Monitor | undefined,
  findings: undefined as Finding[] | undefined,
  review: undefined as Review | undefined,
  fleet: undefined as FleetTask[] | undefined,
  palette: undefined as PaletteState | undefined,
  device: undefined as Device | undefined,
  draft2: { changes: [] as Change[], note: "", role: "", name: "", hex: "#7a4b55", target: "", accent: "", spread: "" },
  saving: false,
  caret: 0,
  paletteAt: 0,
  live: false,
  lastUpdate: 0,
  chartRange: 24,
  reviewIndex: 0,
  reviewKey: undefined as string | undefined,
  drafts: {} as Record<string, { text: string }>,
  reviewView: "front",
  findingsShown: FINDINGS_PAGE,
  pending: undefined as Pending | undefined,
  lightbox: undefined as { images: { src: string; label: string }[]; index: number; zoomed: boolean } | undefined,
};

const app = document.getElementById("app") as HTMLElement;
const lightbox = document.getElementById("lightbox") as HTMLElement;
const toasts = document.getElementById("toasts") as HTMLElement;

const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const icon = (key: IconKey, size = "") => `<svg class="ic ${size}" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;
const safeHex = (value: unknown) => (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : "#000000");
const webLink = (url: string) => (/^https?:\/\//i.test(url) ? url : "#");
const img = (path: string) => `/img/${path.split("/").map(encodeURIComponent).join("/")}`;
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const ago = (ms: number) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
};

function kindStyle(kind: string | undefined): (typeof KIND_STYLES)[number] | "other" {
  if (!kind) return "other";
  const mapped = state.summary?.kinds[kind] ?? kind;
  const direct = KIND_STYLES.find((k) => k === mapped);
  if (direct) return direct;
  const prefix = KIND_STYLES.find((k) => mapped.startsWith(`${k}-`));
  return prefix ?? "other";
}
const kindBadge = (kind: string | undefined, size = "") => {
  const style = kindStyle(kind);
  return `<span class="sw k-${style}" title="${esc(kind ?? "")}">${icon(style, size)}</span>`;
};
const kindIcon = (kind: string | undefined) => {
  const style = kindStyle(kind);
  return `<span class="k-${style}" style="background:none" title="${esc(kind ?? "")}">${icon(style)}</span>`;
};

type Route = "overview" | "monitor" | "qa" | "review" | "waiting" | "approved" | "fleet";
function route(): Route {
  const path = location.pathname;
  if (path === "/monitor/qa") return "qa";
  if (path === "/review") return "review";
  if (path === "/review/waiting") return "waiting";
  if (path === "/review/approved") return "approved";
  if (path === "/fleet") return "fleet";
  if (path === "/monitor") return "monitor";
  return "overview";
}
const ROUTE_PATH: Record<Route, string> = { overview: "/overview", monitor: "/monitor", qa: "/monitor/qa", review: "/review", waiting: "/review/waiting", approved: "/review/approved", fleet: "/fleet" };

function navigate(path: string) {
  history.pushState(null, "", path);
  onRoute();
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json() as Promise<T>;
}

async function load(force = false) {
  const r = route();
  if ((r === "qa" || r === "monitor") && (force || !state.findings)) state.findings = (await getJson<{ items: Finding[] }>("/api/findings")).items;
  if ((r === "review" || r === "waiting" || r === "approved") && (force || !state.review)) state.review = await getJson<Review>("/api/review");
  if (r === "overview" && state.summary?.palette && (force || !state.palette)) state.palette = await getJson<PaletteState>("/api/palette");
  if (r === "fleet" && (force || !state.fleet)) state.fleet = (await getJson<{ tasks: FleetTask[] }>("/api/fleet")).tasks;
  render();
}

function onRoute() {
  state.findingsShown = FINDINGS_PAGE;
  render();
  load().catch((error) => toast(String(error), "error"));
}

function navItems(): { route: Route; icon: IconKey; label: string; group: string; count?: number; tone?: string }[] {
  const c = state.summary?.counts;
  const items: { route: Route; icon: IconKey; label: string; group: string; count?: number; tone?: string }[] = [
    { route: "overview", icon: "overview", label: "Overview", group: "Overview" },
    { route: "monitor", icon: "monitor", label: "Generation", group: "Monitor" },
    { route: "qa", icon: "qa", label: "QA findings", group: "Monitor", count: c?.openFindings, tone: "warn" },
    { route: "review", icon: "review", label: "To review", group: "Review", count: c?.toReview, tone: "hot" },
    { route: "waiting", icon: "waiting", label: "Waiting on redraw", group: "Review", count: c?.commented, tone: "wait" },
    { route: "approved", icon: "approved", label: "Approved", group: "Review", count: c?.approved },
  ];
  if (state.summary?.fleet) items.push({ route: "fleet", icon: "fleet", label: "Fleet", group: "Agents" });
  return items;
}

function sidebar(): string {
  const current = route();
  let group = "";
  const links = navItems()
    .map((item) => {
      const heading = item.group !== group ? `<div class="group">${esc((group = item.group))}</div>` : "";
      const count = item.count !== undefined ? `<span class="count ${item.count ? (item.tone ?? "") : ""}">${item.count}</span>` : "";
      return `${heading}<a href="${ROUTE_PATH[item.route]}" data-nav class="${item.route === current ? "on" : ""}"${item.route === current ? ` aria-current="page"` : ""} title="${esc(item.label)}${item.count ? ` (${item.count})` : ""}">${icon(item.icon)}<span class="label">${esc(item.label)}</span>${count}</a>`;
    })
    .join("");
  const m = state.monitor;
  const mini = app.classList.contains("mini");
  return `<aside class="side">
    <div class="brand"><div class="sigil"></div><span>${esc(state.summary?.title ?? "assetgen")}</span></div>
    <nav class="nav" aria-label="Sections">${links}</nav>
    <div class="live" title="${state.live ? "live" : "reconnecting"}"><span class="dot ${state.live ? "on" : ""}"></span><span class="label">${state.live ? "live" : "reconnecting"} · <span data-ago>${state.lastUpdate ? ago(state.lastUpdate) : "…"}</span></span>
      ${m ? `<span class="gpu mono label">${icon("gpu", "sm")}<span>GPU ${m.gpu.busy ? "in use" : "idle"}</span>${m.pipeline.current ? `<span class="ellipsis" title="${esc(m.pipeline.current)}">${esc(m.pipeline.current)}</span>` : ""}</span>` : ""}</div>
    <button class="collapse" data-action="collapse" aria-expanded="${!mini}" aria-label="${mini ? "Expand sidebar" : "Collapse sidebar"}" title="${mini ? "Expand sidebar" : "Collapse sidebar"}">${icon(mini ? "expand" : "collapse")}<span class="label">${mini ? "Expand sidebar" : "Collapse sidebar"}</span></button>
  </aside>`;
}

function tabs(): string {
  const current = route();
  const c = state.summary?.counts;
  const items: [Route, IconKey, string, number | undefined][] = [
    ["overview", "overview", "Overview", undefined],
    ["monitor", "monitor", "Monitor", undefined],
    ["review", "review", "Review", c?.toReview],
    ["qa", "qa", "QA", c?.openFindings],
  ];
  if (state.summary?.fleet) items.push(["fleet", "fleet", "Fleet", undefined]);
  const active = (r: Route) => r === current || (r === "review" && (current === "waiting" || current === "approved"));
  return `<nav class="tabs" aria-label="Sections" style="--tabs:${items.length}">${items
    .map(([r, i, label, count]) => `<a href="${ROUTE_PATH[r]}" data-nav class="${active(r) ? "on" : ""}"${active(r) ? ` aria-current="page"` : ""}>${icon(i)}${count ? `<span class="count hot">${count}</span>` : ""}${label}</a>`)
    .join("")}</nav>`;
}

function render() {
  const views: Record<Route, () => string> = { overview: overviewView, monitor: monitorView, qa: qaView, review: reviewView, waiting: () => decidedView("commented"), approved: () => decidedView("approved"), fleet: fleetView };
  const r = route();
  const focused = document.activeElement as HTMLElement | null;
  const keep = focused?.id && (focused.tagName === "TEXTAREA" || focused.tagName === "INPUT") ? { id: focused.id, value: (focused as HTMLInputElement).value, start: (focused as HTMLInputElement).selectionStart } : undefined;
  app.innerHTML = `${sidebar()}<main class="main">${views[r]()}</main>${tabs()}`;
  if (keep) {
    const field = document.getElementById(keep.id) as HTMLInputElement | null;
    if (field) {
      field.value = keep.value;
      field.focus();
      if (keep.start !== null) field.setSelectionRange(keep.start, keep.start);
    }
  }
  if (r === "review") updateTagHints();
  document.title = `${state.summary?.title ?? "assetgen"} · ${navItems().find((i) => i.route === r)?.label ?? ""}`;
}

function sparkPath(values: number[], width: number, height: number): { line: string; area: string } {
  const top = Math.max(...values, 1);
  const step = width / Math.max(values.length - 1, 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(height - (v / top) * (height - 8)).toFixed(1)}`);
  return { line: `M${points.join(" L")}`, area: `M0,${height} L${points.join(" L")} L${width},${height}Z` };
}

function chart(hourly: number[]): string {
  const values = hourly.slice(-state.chartRange);
  const width = 600;
  const height = 160;
  const { line, area } = sparkPath(values, width, height);
  const step = width / values.length;
  const hits = values
    .map((v, i) => `<rect class="hit" x="${(i * step).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${height}"><title>${values.length - i - 1}–${values.length - i} h ago: ${v} images</title></rect>`)
    .join("");
  return `<svg class="chart" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="images per hour">
    <defs><linearGradient id="ember-fade" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#ff6b2c" stop-opacity=".5"/><stop offset="1" stop-color="#ff6b2c" stop-opacity="0"/></linearGradient></defs>
    <g class="grid"><line x1="0" y1="40" x2="${width}" y2="40"/><line x1="0" y1="80" x2="${width}" y2="80"/><line x1="0" y1="120" x2="${width}" y2="120"/></g>
    <path class="area" d="${area}"/><path class="line" d="${line}"/>${hits}</svg>
    <div class="axis mono"><span>${state.chartRange === 24 ? "24 h" : "7 days"} ago</span><span>peak ${Math.max(...values, 0)} / h · now</span></div>`;
}

function ring(fraction: number): string {
  const pct = Math.round(fraction * 100);
  return `<div class="ring" style="background:conic-gradient(var(--ember) 0 ${pct}%, var(--line) ${pct}% 100%)"><b>${pct}%</b></div>`;
}

function thumb(path: string, tag: string, group: string, index: number): string {
  return `<button class="thumb" data-lightbox="${esc(group)}" data-index="${index}"><img loading="lazy" src="${img(path)}" alt="${esc(tag)}"><span class="tag">${esc(tag)}</span></button>`;
}

function monitorView(): string {
  const m = state.monitor;
  const c = state.summary?.counts;
  if (!m) return `<div class="empty">${icon("live")}<p>Connecting…</p></div>`;
  const cov = m.coverage;
  const pctOf = (n: number) => (cov.total ? (n / cov.total) * 100 : 0);
  const hourly = m.throughput.hourly;
  const previousHour = hourly.at(-2) ?? 0;
  const delta = m.throughput.lastHour - previousHour;
  const progress = m.pipeline.currentProgress;
  const kinds = Object.entries(cov.byKind).sort((a, b) => a[0].localeCompare(b[0]));
  const latestGroup = m.latest.map((i) => ({ src: img(i.path), label: `${i.asset} · ${i.round} · ${i.view}` }));
  lightboxGroups.latest = latestGroup;
  return `
  <div class="topbar"><h1>${icon("monitor", "lg")} Generation</h1>
    <div class="chips"><button class="chip ${state.chartRange === 24 ? "on" : ""}" data-range="24">24 h</button><button class="chip ${state.chartRange === 168 ? "on" : ""}" data-range="168">7 d</button></div></div>
  <div class="cards">
    <div class="card"><div class="label">${icon("coverage", "sm")} Coverage</div><div class="kpi">${cov.covered}<small> / ${cov.total}</small></div>
      <div class="bar"><i style="width:${pctOf(cov.covered)}%;background:var(--moss)"></i><i style="width:${pctOf(cov.partial)}%;background:var(--gold)"></i></div>
      <div class="mono" style="margin-top:6px">${cov.covered} covered · ${cov.partial} partial · ${cov.missing} missing</div></div>
    <div class="card"><div class="label">${icon("chart", "sm")} Last hour</div><div class="kpi">${m.throughput.lastHour}<small> images</small></div>
      <div class="mono ${delta >= 0 ? "up" : "down"}" style="margin-top:8px">${delta >= 0 ? "▲" : "▼"} ${Math.abs(delta)} vs. the hour before</div></div>
    <div class="card"><div class="label">${icon("queue", "sm")} Left in queue</div><div class="kpi">${m.pipeline.remaining}<small> images</small></div>
      <div class="mono" style="margin-top:8px">${m.pipeline.rows.filter((r) => r.state !== "done").length} manifests to run · ${m.throughput.total} drawn</div></div>
    <a class="card" href="/review" data-nav style="text-decoration:none;color:inherit"><div class="label">${icon("review", "sm")} Human review</div><div class="kpi hot">${c?.toReview ?? 0}<small> to review</small></div>
      <div class="mono" style="margin-top:8px">${c?.approved ?? 0} approved · ${c?.commented ?? 0} waiting on a redraw</div></a>
  </div>
  <div class="grid-2">
    <div class="card"><div class="label">${icon("chart", "sm")} Images per hour</div>${chart(hourly)}</div>
    <div class="card"><div class="label">${icon("queue", "sm")} Running now</div>
      <div class="batch">${ring(progress && progress.expected ? progress.present / progress.expected : 0)}
        <div><div class="batch-name">${esc(m.pipeline.current ?? "nothing running")}</div><div class="mono">${progress ? `${progress.present} of ${progress.expected} images` : ""}</div><div class="mono">queue from ${esc(m.pipeline.source)}</div></div></div>
      <ul class="queue">${m.pipeline.rows.map((r) => `<li class="${r.state}"><span class="s"></span><span>${esc(r.name)}</span><span class="mono">${r.present}/${r.expected}</span></li>`).join("")}</ul></div>
  </div>
  <div class="grid-2">
    <div class="card"><div class="label">${icon("coverage", "sm")} Coverage by kind</div>
      <table class="kinds"><tr><th></th><th>kind</th><th class="meter"></th><th>covered</th><th>partial</th><th>missing</th></tr>
      ${kinds.map(([kind, counts]) => {
        const total = (counts.covered ?? 0) + (counts.partial ?? 0) + (counts.missing ?? 0) || 1;
        return `<tr><td>${kindBadge(kind, "sm")}</td><td>${esc(kind)}</td><td class="meter"><div class="bar"><i style="width:${((counts.covered ?? 0) / total) * 100}%;background:var(--moss)"></i><i style="width:${((counts.partial ?? 0) / total) * 100}%;background:var(--gold)"></i></div></td><td>${counts.covered ?? 0}</td><td>${counts.partial ?? 0}</td><td>${counts.missing ?? 0}</td></tr>`;
      }).join("")}</table></div>
    <div class="stack" style="margin:0">
      <div class="card"><div class="label">${icon("gpu", "sm")} GPU</div>
        <div class="gpu" style="margin-top:8px"><span class="sw ${m.gpu.busy ? "s-busy" : "s-idle"}">${icon("gpu")}</span><div><b>${m.gpu.busy ? "In use" : "Idle"}</b> <span class="muted">${m.gpu.users.length ? `by ${m.gpu.users.length} process${m.gpu.users.length > 1 ? "es" : ""}` : ""}</span><div class="mono">${esc(m.gpu.detail)}</div></div></div>
        ${m.gpu.users.map((u) => `<div class="mono" style="margin-top:6px">${u.pid} · ${esc(u.command)}</div>`).join("")}</div>
      <div class="card"><div class="label">${icon("qa", "sm")} QA</div>
        <div class="kpi">${c?.openFindings ?? 0}<small> open findings</small></div>
        <div class="mono" style="margin-top:6px">${c?.waitingQa ?? 0} assets wait for QA · <a href="/monitor/qa" data-nav>open findings →</a></div></div>
    </div>
  </div>
  ${deviceView(false)}
  <div class="card" style="margin-top:14px"><div class="label">${icon("images", "sm")} Latest images</div>
    <div class="strip">${m.latest.map((i, n) => thumb(i.path, `${i.asset} · ${i.round} · ${i.view} · ${time(i.mtime)}`, "latest", n)).join("")}</div></div>`;
}

const lightboxGroups: Record<string, { src: string; label: string }[]> = {};

function filters(): URLSearchParams {
  return new URLSearchParams(location.search);
}

function setFilter(key: string, value: string | undefined) {
  const params = filters();
  if (value === undefined || value === "" || params.get(key) === value) params.delete(key);
  else params.set(key, value);
  history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
  state.findingsShown = FINDINGS_PAGE;
  render();
}

function qaView(): string {
  const items = state.findings;
  if (!items) return `<div class="empty">${icon("qa")}<p>Loading findings…</p></div>`;
  const f = filters();
  const status = f.get("status") ?? "open";
  const severity = f.get("severity");
  const kind = f.get("kind");
  const query = (f.get("q") ?? "").toLowerCase();
  const redrawn = f.get("redrawn") === "1";
  const statusOf = (x: Finding) => (x.open ? "open" : (x.status ?? ""));
  const matches = items.filter(
    (x) =>
      (status === "all" || statusOf(x) === status) &&
      (!severity || x.severity === severity) &&
      (!kind || x.kind === kind) &&
      (!redrawn || Boolean(x.redraw?.image)) &&
      (!query || `${x.asset} ${x.what ?? ""} ${x.fix ?? ""} ${x.id}`.toLowerCase().includes(query)),
  );
  const countBy = (pred: (x: Finding) => boolean) => items.filter(pred).length;
  const kinds = [...new Set(items.map((x) => x.kind).filter(Boolean))].sort() as string[];
  const shown = matches.slice(0, state.findingsShown);
  for (const x of shown) lightboxGroups[`f-${x.id}`] = [x.image, x.redraw?.image].filter(Boolean).map((p, i) => ({ src: img(p as string), label: `${x.asset} · ${x.view ?? ""} · ${i ? `redraw ${x.redraw?.round}` : `flagged ${x.round}`}` }));
  return `
  <div class="topbar"><h1>${icon("qa", "lg")} QA findings</h1><span class="mono">${matches.length} of ${items.length}</span></div>
  <div class="filters">
    <label class="search">${icon("search", "sm")}<input type="search" id="finding-search" placeholder="Search asset or text" value="${esc(f.get("q") ?? "")}"></label>
    <span class="sep"></span>
    ${[["open", "open & requested", (x: Finding) => x.open], ["closed", "closed", (x: Finding) => x.status === "closed"], ["accepted", "accepted", (x: Finding) => x.status === "accepted"], ["all", "all", () => true]]
      .map(([key, label, pred]) => `<button class="chip ${status === key ? "on" : ""}" data-filter="status" data-value="${key}">${label} ${countBy(pred as (x: Finding) => boolean)}</button>`).join("")}
    <span class="sep"></span>
    ${(["major", "medium", "minor"] as const).map((s) => `<button class="chip sev-${s} ${severity === s ? "on" : ""}" data-filter="severity" data-value="${s}">${icon(s, "sm")} ${s} ${countBy((x) => x.severity === s && (status === "all" || statusOf(x) === status))}</button>`).join("")}
    <span class="sep"></span>
    <select id="finding-kind" aria-label="kind"><option value="">${"all kinds"}</option>${kinds.map((k) => `<option ${k === kind ? "selected" : ""}>${esc(k)}</option>`).join("")}</select>
    <button class="chip ${redrawn ? "on" : ""}" data-filter="redrawn" data-value="1">${icon("eye", "sm")} redrawn only</button>
  </div>
  ${shown.length ? shown.map(findingCard).join("") : `<div class="empty">${icon("empty")}<p>No finding matches these filters.</p></div>`}
  ${matches.length > shown.length ? `<div class="more"><button class="btn ghost" data-action="more">Show ${Math.min(FINDINGS_PAGE, matches.length - shown.length)} more</button></div>` : ""}`;
}

function findingCard(x: Finding): string {
  const before = x.image;
  const after = x.redraw?.image;
  const visual =
    before && after
      ? `<div class="compare"><img src="${img(before)}" alt="before" loading="lazy"><img class="after" src="${img(after)}" alt="after" loading="lazy"><span class="handle"></span><span class="lbl l">before · ${esc(x.round)}</span><span class="lbl r">after · ${esc(x.redraw?.round)}</span><input type="range" min="0" max="100" value="50" aria-label="compare before and after" data-compare></div>`
      : before || after
        ? `<button class="thumb" data-lightbox="f-${esc(x.id)}" data-index="0"><img loading="lazy" src="${img((before ?? after) as string)}" alt=""><span class="tag">${before ? `flagged · ${esc(x.round)}` : `redraw · ${esc(x.redraw?.round)}`}</span></button>`
        : `<div class="thumb empty" style="display:grid;place-items:center;cursor:default">${icon("images")}<span class="mono">no image file</span></div>`;
  const statusClass = x.open ? "status-open" : `status-${x.status}`;
  const redraw = !x.redraw
    ? `<span class="muted">not queued for a redraw yet: no new prompt exists</span>`
    : `${x.redraw.image ? "redrawn in" : "queued for"} <b>${esc(x.redraw.round)}</b>${x.open && x.redraw.image ? ` <span class="muted">· waiting for QA to recheck</span>` : ""}`;
  return `<article class="finding" id="finding-${esc(x.id)}">
    <div>${visual}</div>
    <div>
      <h3>${kindIcon(x.kind)}${esc(x.asset)} <span class="chip">${esc(x.view ?? "")}</span><span class="chip sev-${esc(x.severity)}">${icon((["major", "medium", "minor"].includes(x.severity ?? "") ? x.severity : "minor") as IconKey, "sm")} ${esc(x.severity)}</span><span class="chip ${statusClass}">${icon(x.open ? "hourglass" : "approved", "sm")} ${esc(x.status)}</span><span class="mono">pass ${esc(x.pass ?? "?")} · ${esc(x.id)}</span></h3>
      <p class="what">${esc((x.what ?? "no description in the findings file").replace(/\.$/, ""))}.</p>
      <dl class="kv"><dt>requested change</dt><dd>${esc(x.fix ?? "none recorded")}</dd><dt>redraw</dt><dd>${redraw}</dd></dl>
      ${x.redraw?.prompt ? `<details class="prompt"><summary>${icon("prompt", "sm")} Prompt used <span class="mono">${esc(x.redraw.promptSource)}</span></summary><p>${esc(x.redraw.prompt)}</p></details>` : x.redraw ? `<p class="mono">no prompt found for this round in the manifests</p>` : ""}
    </div></article>`;
}

function reviewQueue(): ReviewItem[] {
  const pending = state.pending;
  return (state.review?.toReview ?? []).filter((i) => !(pending && pending.asset === i.asset && pending.round === i.round));
}

const reviewKey = (item: ReviewItem) => `${item.asset}|${item.round}`;

function draft() {
  const key = state.reviewKey ?? "";
  state.drafts[key] ??= { text: "" };
  return state.drafts[key];
}

function currentItem(): ReviewItem | undefined {
  const queue = reviewQueue();
  if (!queue.length) return undefined;
  const kept = queue.findIndex((i) => reviewKey(i) === state.reviewKey);
  state.reviewIndex = kept >= 0 ? kept : Math.min(Math.max(state.reviewIndex, 0), queue.length - 1);
  const item = queue[state.reviewIndex];
  state.reviewKey = reviewKey(item);
  return item;
}

function historyList(history: Decision[]): string {
  if (!history.length) return `<div class="history"><div class="label">History</div><ul><li>No decision yet</li></ul></div>`;
  return `<div class="history"><div class="label">History</div><ul>${[...history]
    .reverse()
    .map((d) => {
      const failed = Object.entries(d.notified ?? {}).filter(([, ok]) => !ok).map(([n]) => n);
      return `<li>${esc(new Date(d.at).toLocaleString())} · <b class="${d.decision === "approved" ? "status-closed" : ""}">${esc(d.decision)}</b> · round ${esc(d.round)}${d.comment ? ` · ${esc(d.comment)}` : ""}${Object.entries(d.view_comments).map(([v, t]) => ` · <i>${esc(v)}</i>: ${esc(t)}`).join("")}${failed.length ? ` · <span class="down">notify failed: ${esc(failed.join(", "))}</span>` : ""}</li>`;
    })
    .join("")}</ul></div>`;
}

function reviewView(): string {
  if (!state.review) return `<div class="empty">${icon("review")}<p>Loading the review queue…</p></div>`;
  const queue = reviewQueue();
  const item = currentItem();
  const header = `<div class="topbar"><h1>${icon("review", "lg")} Review queue</h1>${queue.length ? `<div class="progress-q">${state.reviewIndex + 1} of ${queue.length} <div class="bar"><i style="width:${((state.reviewIndex + 1) / queue.length) * 100}%;background:var(--ember)"></i></div> newest first</div>` : ""}</div>`;
  const banner = state.review.error ? `<div class="toast error" style="position:static;margin-bottom:14px">${icon("alert")}<span>${esc(state.review.error)}</span></div>` : "";
  if (!item) {
    return `${header}${banner}<div class="empty">${icon("empty")}<p>Nothing waits for review.</p><p class="mono">${state.review.waitingQa.length} assets wait for QA · ${state.review.openFindings.length} have open findings</p></div>`;
  }
  const views = Object.keys(item.views);
  if (!views.includes(state.reviewView)) state.reviewView = views[0];
  const shown = item.views[state.reviewView];
  lightboxGroups.review = views.map((v) => ({ src: img(item.views[v].path), label: `${item.asset} · ${v} · ${item.views[v].round}` }));
  return `${header}${banner}
  <div class="review">
    <div>
      <div class="stage" data-swipe>
        <img src="${img(shown.path)}" alt="${esc(item.asset)} ${esc(state.reviewView)}" data-lightbox="review" data-index="${views.indexOf(state.reviewView)}">
        <button class="nav-btn prev" data-action="prev-view" aria-label="previous view">${icon("prev")}</button>
        <button class="nav-btn next" data-action="next-view" aria-label="next view">${icon("next")}</button>
        <button class="chip zoom" data-lightbox="review" data-index="${views.indexOf(state.reviewView)}">${icon("fullscreen", "sm")} fullscreen <kbd>F</kbd></button>
      </div>
      <div class="views">${views
        .map((v, n) => `<button class="view ${v === state.reviewView ? "on" : ""}" data-view="${v}"><span class="thumb"><img loading="lazy" src="${img(item.views[v].path)}" alt=""></span>${esc(v)}${item.views[v].new ? ` <span class="chip new">new</span>` : ""} <kbd>${n + 1}</kbd></button>`)
        .join("")}</div>
    </div>
    <div class="panel">
      <h2>${kindIcon(item.kind)}${esc(item.asset)}</h2>
      <div class="meta">${esc(item.kind ?? "")} · round ${esc(item.round)} · ${views.length} views · drawn ${time(item.newest)}</div>
      <div class="qa-ok">${icon("approved", "sm")} QA reviewed all ${views.length} views · no open finding</div>
      ${views.some((v) => item.views[v].new) ? `<div class="meta">${views.filter((v) => item.views[v].new).length} new since the approval: the approved views stay as they are</div>` : ""}
      <div class="dock">
        <button class="btn approve block" data-action="approve">${icon("approve")} Approve <kbd>A</kbd></button>
        <button class="btn reject block only-phone" data-action="focus-comment">${icon("comment")} Comment</button>
      </div>
      <div class="label" style="margin:14px 0 6px">${icon("comment", "sm")} Not ok? Comment for a redraw <kbd>C</kbd></div>
      <textarea id="comment-text" placeholder="What should the redraw change? Name views with ${views.map((v) => `@${esc(v)}`).join(" ")}">${esc(draft().text)}</textarea>
      <div class="tag-menu" id="tag-menu" hidden></div>
      <div class="tag-help" id="tag-help"></div>
      <button class="btn reject block" data-action="comment">${icon("comment")} Send comment <kbd>Ctrl ↵</kbd></button>
      ${historyList(item.history)}
    </div>
  </div>
  <div class="kbar">${icon("keyboard")} <span><kbd>A</kbd> approve</span><span><kbd>C</kbd> comment</span><span><kbd>J</kbd>/<kbd>K</kbd> next / previous asset</span><span><kbd>1</kbd>–<kbd>${views.length}</kbd> or <kbd>←</kbd><kbd>→</kbd> view</span><span><kbd>F</kbd> fullscreen</span><span>${icon("undo", "sm")} <kbd>U</kbd> undo within 10 s</span></div>`;
}

function decidedView(kind: "commented" | "approved"): string {
  if (!state.review) return `<div class="empty">${icon("review")}<p>Loading…</p></div>`;
  const items = state.review[kind];
  const title = kind === "approved" ? "Approved" : "Waiting on a redraw";
  const headerIcon: IconKey = kind === "approved" ? "approved" : "waiting";
  if (!items.length) return `<div class="topbar"><h1>${icon(headerIcon, "lg")} ${title}</h1></div><div class="empty">${icon("empty")}<p>${kind === "approved" ? "Nothing approved yet." : "No comment waits on a redraw."}</p></div>`;
  return `<div class="topbar"><h1>${icon(headerIcon, "lg")} ${title}</h1><span class="mono">${items.length}</span></div>
  <div class="tiles">${items
    .map((item) => {
      const views = Object.keys(item.views);
      lightboxGroups[`d-${item.asset}`] = views.map((v) => ({ src: img(item.views[v].path), label: `${item.asset} · ${v} · ${item.views[v].round}` }));
      return `<div class="tile" id="${kind}-${esc(item.asset)}"><h3>${kindIcon(item.kind)}${esc(item.asset)} <span class="mono">round ${esc(item.round)}</span></h3>
        <div class="strip">${views.map((v, n) => thumb(item.views[v].path, v, `d-${item.asset}`, n)).join("")}</div>${historyList(item.history)}</div>`;
    })
    .join("")}</div>`;
}

function fleetView(): string {
  if (!state.fleet) return `<div class="empty">${icon("fleet")}<p>Loading Fleet…</p></div>`;
  return `<div class="topbar"><h1>${icon("fleet", "lg")} Fleet</h1><span class="mono">${state.fleet.length} tasks</span></div>
  <div class="fleet">${state.fleet
    .map((t) => {
      const waits = [
        ...t.questions.map((q) => `<span class="badge wait">${icon("question", "sm")} ${esc(q)}</span>`),
        t.paused ? `<span class="badge wait">${icon("paused", "sm")} Paused</span>` : "",
        t.needsAttention ? `<span class="badge attn">${icon("attention", "sm")} NeedsAttention</span>` : "",
      ].join("");
      return `<div class="task"><div><b>${esc(t.name)}</b><div class="mono">${esc(t.phase)}</div></div><div class="muted">${esc(t.request)}</div>
        <div>${waits || `<span class="faint">not waiting</span>`}</div>
        <div style="text-align:right">${t.result ? `<span class="outcome-${esc(t.result.outcome)}" title="${esc(t.result.summary)}">${esc(t.result.outcome)} · g${t.result.generation}</span>` : `<span class="faint">no result</span>`}
        ${t.changes.map((u) => `<div><a href="${esc(webLink(u))}" target="_blank" rel="noreferrer">${icon("change", "sm")} ${esc(u.split("/").slice(-3).join("/").replace("/pull/", "#"))}</a></div>`).join("")}</div></div>`;
    })
    .join("")}</div>`;
}

function toast(message: string, tone = "", action?: { label: string; run: () => void }) {
  const el = document.createElement("div");
  el.className = `toast ${tone}`;
  el.innerHTML = `${icon(tone === "error" ? "alert" : "approved")}<span>${esc(message)}</span>`;
  if (action) {
    const button = document.createElement("button");
    button.className = "btn ghost";
    button.innerHTML = `${icon("undo", "sm")} ${esc(action.label)}`;
    button.onclick = () => {
      action.run();
      el.remove();
    };
    el.append(button);
  }
  toasts.append(el);
  setTimeout(() => el.remove(), action ? UNDO_MS : 5000);
}

async function commit(pending: Pending) {
  let recorded = false;
  try {
    const res = await fetch("/api/decisions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pending.body), keepalive: true });
    if (!res.ok) {
      const { error } = (await res.json().catch(() => ({ error: res.statusText }))) as { error: string };
      toast(`Not recorded: ${error}`, "error");
    } else {
      recorded = true;
    }
  } catch {
    toast(`Not recorded: ${pending.asset} could not reach the dashboard. Try again.`, "error");
  }
  if (recorded) delete state.drafts[`${pending.asset}|${pending.round}`];
  else state.reviewKey = `${pending.asset}|${pending.round}`;
  if (state.pending === pending) state.pending = undefined;
  try {
    state.review = await getJson<Review>("/api/review");
    state.summary = await getJson<Summary>("/api/summary");
  } catch {}
  render();
}

function flushPending() {
  const pending = state.pending;
  if (!pending) return;
  clearTimeout(pending.timer);
  void commit(pending);
}

function decide(kind: "approve" | "comment") {
  const item = currentItem();
  if (!item) return;
  const body: Record<string, unknown> = { asset: item.asset, round: item.round, decision: kind };
  if (kind === "comment") {
    const text = draft().text.trim();
    const unknown = viewTags(text).filter((t) => !Object.keys(item.views).includes(t));
    if (unknown.length) {
      toast(`Unknown view tag ${unknown.map((t) => `@${t}`).join(", ")}.`, "error");
      return;
    }
    const dangling = danglingTag(text);
    if (dangling) {
      toast(`@${dangling} needs text after it.`, "error");
      return;
    }
    if (!text) {
      toast("Write what the redraw should change first.", "error");
      (document.getElementById("comment-text") as HTMLTextAreaElement).focus();
      return;
    }
    body.text = text;
  }
  flushPending();
  const pending: Pending = { asset: item.asset, round: item.round, body, label: kind === "approve" ? "Approved" : "Comment sent", timer: 0 };
  pending.timer = window.setTimeout(() => void commit(pending), UNDO_MS);
  state.pending = pending;
  state.reviewView = "front";
  toast(`${pending.label}: ${item.asset}`, "", {
    label: "Undo",
    run: () => {
      clearTimeout(pending.timer);
      if (state.pending === pending) state.pending = undefined;
      state.reviewKey = `${pending.asset}|${pending.round}`;
      render();
    },
  });
  render();
}

function undo() {
  const pending = state.pending;
  if (!pending) return;
  clearTimeout(pending.timer);
  state.pending = undefined;
  state.reviewKey = `${pending.asset}|${pending.round}`;
  toasts.replaceChildren();
  toast(`Undone: ${pending.asset}`);
  render();
}

function stepView(delta: number) {
  const item = currentItem();
  if (!item) return;
  const views = Object.keys(item.views);
  state.reviewView = views[(views.indexOf(state.reviewView) + delta + views.length) % views.length];
  render();
}

function stepAsset(delta: number) {
  state.reviewIndex += delta;
  state.reviewKey = undefined;
  state.reviewView = "front";
  render();
}

function openLightbox(group: string, index: number) {
  const images = lightboxGroups[group];
  if (!images?.length) return;
  state.lightbox = { images, index, zoomed: false };
  renderLightbox();
}

function renderLightbox() {
  const box = state.lightbox;
  if (!box) {
    lightbox.hidden = true;
    lightbox.innerHTML = "";
    return;
  }
  const current = box.images[box.index];
  lightbox.hidden = false;
  lightbox.innerHTML = `<header><span>${esc(current.label)}</span><span class="chips"><span class="mono">${box.index + 1} / ${box.images.length}</span><button class="btn ghost" data-action="close-lightbox" aria-label="close">${icon("close")}</button></span></header>
    <div class="frame ${box.zoomed ? "zoomed" : ""}" data-action="zoom"><img src="${current.src}" alt="${esc(current.label)}"></div>
    <footer>${box.images.length > 1 ? `<button class="btn ghost" data-action="lb-prev">${icon("prev")}</button>${box.images.map((im, i) => `<button class="chip ${i === box.index ? "on" : ""}" data-lb="${i}">${esc(im.label.split(" · ").at(-1) ?? i + 1)}</button>`).join("")}<button class="btn ghost" data-action="lb-next">${icon("next")}</button>` : ""}</footer>`;
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const nav = target.closest<HTMLAnchorElement>("a[data-nav]");
  if (nav && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    navigate(nav.getAttribute("href") ?? "/");
    return;
  }
  const lb = target.closest<HTMLElement>("[data-lightbox]");
  if (lb) return openLightbox(lb.dataset.lightbox ?? "", Number(lb.dataset.index ?? 0));
  const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
  const box = state.lightbox;
  switch (action) {
    case "collapse":
      app.classList.toggle("mini");
      localStorage.setItem("sidebar", app.classList.contains("mini") ? "mini" : "full");
      return render();
    case "approve":
      return decide("approve");
    case "comment":
      return decide("comment");
    case "focus-comment":
      return document.getElementById("comment-text")?.focus();
    case "prev-view":
      return stepView(-1);
    case "next-view":
      return stepView(1);
    case "more":
      state.findingsShown += FINDINGS_PAGE;
      return render();
    case "close-lightbox":
      state.lightbox = undefined;
      return renderLightbox();
    case "zoom":
      if (box) box.zoomed = !box.zoomed;
      return renderLightbox();
    case "lb-prev":
    case "lb-next":
      if (box) box.index = (box.index + (action === "lb-next" ? 1 : -1) + box.images.length) % box.images.length;
      return renderLightbox();
  }
  const lbIndex = target.closest<HTMLElement>("[data-lb]");
  if (lbIndex && box) {
    box.index = Number(lbIndex.dataset.lb);
    return renderLightbox();
  }
  const tagOption = target.closest<HTMLElement>("[data-tag]");
  if (tagOption) return insertTag(tagOption.dataset.tag ?? "", true);
  const view = target.closest<HTMLElement>("[data-view]");
  if (view) {
    state.reviewView = view.dataset.view ?? "front";
    if (draft().text.trim()) return insertTag(state.reviewView, false);
    return render();
  }
  const filter = target.closest<HTMLElement>("[data-filter]");
  if (filter) return setFilter(filter.dataset.filter ?? "", filter.dataset.value);
  const range = target.closest<HTMLElement>("[data-range]");
  if (range) {
    state.chartRange = Number(range.dataset.range);
    return render();
  }
});

document.addEventListener("input", (event) => {
  const target = event.target as HTMLElement;
  if (target instanceof HTMLInputElement && target.dataset.compare !== undefined) {
    target.closest<HTMLElement>(".compare")?.style.setProperty("--split", `${target.value}%`);
  }
  if (target.id === "comment-text") {
    draft().text = (target as HTMLTextAreaElement).value;
    state.caret = (target as HTMLTextAreaElement).selectionStart;
    updateTagHints();
  }
  if (target.id === "finding-search") setFilter("q", (target as HTMLInputElement).value || undefined);
});

document.addEventListener("change", (event) => {
  const target = event.target as HTMLElement;
  if (target.id === "finding-kind") setFilter("kind", (target as HTMLSelectElement).value || undefined);
});

document.addEventListener("keydown", (event) => {
  const typing = event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement;
  if (state.lightbox) {
    if (event.key === "Escape" || event.key === "f") {
      state.lightbox = undefined;
      renderLightbox();
    } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const box = state.lightbox;
      box.index = (box.index + (event.key === "ArrowRight" ? 1 : -1) + box.images.length) % box.images.length;
      renderLightbox();
    }
    return;
  }
  if (route() !== "review") return;
  if (typing) {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      decide("comment");
    } else if (event.key === "Escape") (event.target as HTMLElement).blur();
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const item = currentItem();
  const views = item ? Object.keys(item.views) : [];
  const digit = Number(event.key);
  if (digit >= 1 && digit <= views.length) {
    state.reviewView = views[digit - 1];
    return render();
  }
  const keys: Record<string, () => void> = {
    a: () => decide("approve"),
    c: () => document.getElementById("comment-text")?.focus(),
    j: () => stepAsset(1),
    k: () => stepAsset(-1),
    ArrowRight: () => stepView(1),
    ArrowLeft: () => stepView(-1),
    f: () => item && openLightbox("review", views.indexOf(state.reviewView)),
    u: undo,
  };
  const run = keys[event.key];
  if (run) {
    event.preventDefault();
    run();
  }
});

let touchX = 0;
document.addEventListener("touchstart", (event) => {
  if ((event.target as HTMLElement).closest("[data-swipe]")) touchX = event.touches[0].clientX;
}, { passive: true });
document.addEventListener("touchend", (event) => {
  if (!touchX) return;
  const dx = event.changedTouches[0].clientX - touchX;
  touchX = 0;
  if (Math.abs(dx) > 50) stepView(dx < 0 ? 1 : -1);
}, { passive: true });

window.addEventListener("popstate", onRoute);
window.addEventListener("pagehide", flushPending);

function connect() {
  const source = new EventSource("/events");
  source.addEventListener("update", (event) => {
    const { summary, monitor, device } = JSON.parse((event as MessageEvent).data) as { summary: Summary; monitor: Monitor; device?: Device };
    state.device = device;
    const before = state.summary?.counts;
    state.summary = summary;
    state.monitor = monitor;
    state.live = true;
    state.lastUpdate = Date.now();
    const changed = !before || JSON.stringify(before) !== JSON.stringify(summary.counts);
    if (changed) {
      const r = route();
      if (r === "qa") state.findings = undefined;

      if (r === "waiting" || r === "approved" || (r === "review" && !(document.activeElement instanceof HTMLTextAreaElement))) state.review = undefined;
      load().catch(() => undefined);
    }
    const active = document.activeElement;
    const typing = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement || active instanceof HTMLSelectElement;
    if (route() === "overview" && state.summary?.palette && !typing && (changed || Date.now() - state.paletteAt > 30_000)) {
      state.paletteAt = Date.now();
      getJson<PaletteState>("/api/palette")
        .then((palette) => {
          state.palette = palette;
          const now = document.activeElement;
          if (!(now instanceof HTMLTextAreaElement || now instanceof HTMLInputElement || now instanceof HTMLSelectElement)) render();
        })
        .catch(() => undefined);
    }
    if (!typing || route() === "monitor") render();
  });
  source.onopen = () => {
    state.live = true;
  };
  source.onerror = () => {
    state.live = false;
    render();
  };
}

setInterval(() => {
  const el = document.querySelector("[data-ago]");
  if (el && state.lastUpdate) el.textContent = ago(state.lastUpdate);
}, 1000);

if (localStorage.getItem("sidebar") === "mini") app.classList.add("mini");
if (location.pathname === "/") history.replaceState(null, "", "/overview");
Promise.all([fetch("/icons.svg").then((res) => res.text()), getJson<Summary>("/api/summary")]).then(([sprite, summary]) => {
  const holder = document.createElement("div");
  holder.hidden = true;
  holder.innerHTML = sprite;
  document.body.prepend(holder);
  state.summary = summary;
  onRoute();
});
connect();

function applyChanges(colours: Swatch[], accents: { name: string; hex: string }[], changes: Change[]) {
  let preview = colours.map((c) => ({ ...c, mark: "" }));
  const accentPreview = accents.map((a) => ({ name: a.name, hex: a.hex, mark: "" }));
  for (const change of changes) {
    if (change.op === "add") preview.push({ role: change.role ?? "", name: change.name ?? "", hex: change.hex ?? "#000000", mark: "added" });
    if (change.op === "remove") preview = preview.map((c) => (c.role === change.role && c.name === change.name ? { ...c, mark: "removed" } : c));
    if (change.op === "adjust") preview = preview.map((c) => (c.role === change.role && c.name === change.name ? { ...c, hex: change.hex ?? c.hex, name: change.rename ?? c.name, mark: "changed" } : c));
    if (change.op === "accent") for (const a of accentPreview) if (a.name === change.name) Object.assign(a, { hex: change.hex, mark: "changed" });
  }
  return { preview, accentPreview };
}

function describeChange(c: Change): string {
  const dot = (hex?: string) => (hex ? `<i class="dot" style="background:${safeHex(hex)}"></i>` : "");
  switch (c.op) {
    case "add":
      return `add ${dot(c.hex)}<b>${esc(c.name)}</b> to ${esc(c.role)} <span class="mono">${esc(c.hex)}</span>`;
    case "remove":
      return `remove <b>${esc(c.name)}</b> from ${esc(c.role)}`;
    case "adjust":
      return `adjust <b>${esc(c.name)}</b>${c.hex ? ` to ${dot(c.hex)}<span class="mono">${esc(c.hex)}</span>` : ""}${c.rename ? `, renamed ${esc(c.rename)}` : ""}`;
    case "accent":
      return `accent <b>${esc(c.name)}</b> becomes ${dot(c.hex)}<span class="mono">${esc(c.hex)}</span>`;
    case "reassign":
      return `give ${c.asset ? `asset <b>${esc(c.asset)}</b>` : `kind <b>${esc(c.kind)}</b>`} the accent <b>${esc(c.accent)}</b>`;
    default:
      return `accent spread: ${esc(c.text)}`;
  }
}

function upsert(change: Change) {
  const changes = state.draft2.changes.filter((c) => !(c.op === change.op && c.role === change.role && c.name === change.name && ["adjust", "accent", "remove"].includes(c.op)));
  state.draft2.changes = [...changes, change];
}

function swatchGrid(swatches: (Swatch & { mark?: string })[], editable: boolean): string {
  const roles = [...new Set(swatches.map((s) => s.role))];
  return roles
    .map(
      (role) => `<div class="swatch-role"><div class="label">${esc(role)}</div><div class="swatches">${swatches
        .filter((s) => s.role === role)
        .map(
          (s) => `<div class="swatch ${esc(s.mark ?? "")}"><span class="chip-colour" style="background:${safeHex(s.hex)}"></span><div><b>${esc(s.name)}</b><div class="mono">${esc(s.hex)}${s.mark ? ` · ${esc(s.mark)}` : ""}</div></div>${
            editable && s.mark !== "added"
              ? `<input type="color" value="${safeHex(s.hex)}" data-adjust-role="${esc(s.role)}" data-adjust-name="${esc(s.name)}" title="adjust"><button class="btn ghost" data-remove-role="${esc(s.role)}" data-remove-name="${esc(s.name)}" title="remove">${icon("remove", "sm")}</button>`
              : ""
          }</div>`,
        )
        .join("")}</div></div>`,
    )
    .join("");
}

const STATUS_TONE: Record<string, string> = { proposed: "wait", sampled: "warn", accepted: "ok", rejected: "attn" };

function overviewView(): string {
  const c = state.summary?.counts;
  const cov = state.monitor?.coverage;
  const card = (href: string, key: IconKey, label: string, value: string | number, sub: string) =>
    `<a class="card" href="${href}" data-nav style="text-decoration:none;color:inherit"><div class="label">${icon(key, "sm")} ${label}</div><div class="kpi">${esc(value)}</div><div class="mono">${sub}</div></a>`;
  const kpis = `<div class="cards">
    ${card("/monitor", "coverage", "Coverage", cov ? cov.covered : "…", cov ? `of ${cov.total} assets · ${cov.partial} partial` : "")}
    ${card("/review", "review", "To review", c?.toReview ?? "…", `${c?.approved ?? 0} approved`)}
    ${card("/review/waiting", "waiting", "Waiting on redraw", c?.commented ?? "…", "commented by you")}
    ${card("/monitor/qa", "qa", "Open QA findings", c?.openFindings ?? "…", `${c?.waitingQa ?? 0} assets wait for QA`)}
  </div>`;
  const header = `<div class="topbar"><h1>${icon("overview", "lg")} Overview</h1></div>`;
  const device = deviceView(true);
  if (!state.summary?.palette) return `${header}${kpis}${device}`;
  const pal = state.palette;
  if (!pal) return `${header}${kpis}<div class="empty">${icon("palette")}<p>Loading the palette…</p></div>`;
  const { preview, accentPreview } = applyChanges(pal.colours, pal.accents, state.draft2.changes);
  const accents = pal.accents
    .map((a) => {
      const shown = accentPreview.find((p) => p.name === a.name);
      const drawn = a.assets.filter((x) => x.image);
      lightboxGroups[`acc-${a.name}`] = drawn.map((x) => ({ src: img(x.image as string), label: `${x.asset} · ${a.name} · ${x.round ?? ""}` }));
      return `<div class="card accent ${shown?.mark ?? ""}" style="--accent:${safeHex(shown?.hex ?? a.hex)}">
        <div class="accent-head"><span class="glow"></span><div><b>${esc(a.name)}</b><div class="mono">${esc(shown?.hex ?? a.hex)}${shown?.mark ? " · changed" : ""}</div></div><span class="big">${a.count}</span>
        ${pal.canPropose ? `<input type="color" value="${safeHex(shown?.hex ?? a.hex)}" data-accent="${esc(a.name)}" title="change this accent">` : ""}</div>
        <div class="chips">${Object.entries(a.byKind).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([kind, n]) => `<span class="chip">${kindIcon(kind)}${esc(kind)} ${n}</span>`).join("")}${Object.keys(a.byKind).length > 6 ? `<span class="chip">+${Object.keys(a.byKind).length - 6} kinds</span>` : ""}</div>
        <div class="strip">${drawn.slice(0, 6).map((x, n) => thumb(x.image as string, x.asset, `acc-${a.name}`, n)).join("")}</div>
        <div class="mono">${drawn.length} drawn · ${a.assets.length - drawn.length} planned</div></div>`;
    })
    .join("");
  const d = state.draft2;
  const roles = [...new Set(pal.colours.map((x) => x.role))];
  const editor = pal.canPropose
    ? `<div class="card proposal">
      <h2>${icon("swatch")} Propose a change</h2>
      <p class="muted">Pick a colour on any swatch or accent above to adjust it, or use the rows below. Nothing changes the style guide: saving sends the proposal to the generator, which samples it and records its status.</p>
      <div class="row"><select id="pp-role">${roles.map((r) => `<option ${r === d.role ? "selected" : ""}>${esc(r)}</option>`).join("")}</select><input id="pp-name" placeholder="new colour name" value="${esc(d.name)}"><input type="color" id="pp-hex" value="${safeHex(d.hex)}"><button class="btn ghost" data-action="pp-add">${icon("add", "sm")} Add colour</button></div>
      <div class="row"><input id="pp-target" list="pp-targets" placeholder="asset id or kind" value="${esc(d.target)}"><datalist id="pp-targets">${[...new Set(pal.accents.flatMap((a) => a.assets.flatMap((x) => [x.kind, x.asset])))].map((v) => `<option value="${esc(v)}">`).join("")}</datalist>
        <select id="pp-accent">${pal.accents.map((a) => `<option ${a.name === d.accent ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select><button class="btn ghost" data-action="pp-reassign">${icon("add", "sm")} Reassign accent</button></div>
      <div class="row"><input id="pp-spread" placeholder="accent spread, e.g. favour greens for props" value="${esc(d.spread)}"><button class="btn ghost" data-action="pp-spread">${icon("add", "sm")} Add rule</button></div>
      <ul class="changes">${d.changes.map((ch, i) => `<li>${describeChange(ch)} <button class="btn ghost" data-drop-change="${i}" title="drop">${icon("close", "sm")}</button></li>`).join("") || `<li class="faint">No change yet</li>`}</ul>
      <textarea id="pp-note" placeholder="Why? Anything the generator should know">${esc(d.note)}</textarea>
      <button class="btn approve block" data-action="pp-save" ${d.changes.length && !state.saving ? "" : "disabled"}>${icon("send")} ${state.saving ? "Sending…" : "Send proposal"}</button>
    </div>`
    : "";
  const proposals = pal.proposals.length
    ? `<div class="card"><h2>${icon("prompt")} Proposals</h2><ul class="proposals">${[...pal.proposals]
        .reverse()
        .map((p) => `<li><div><b>${esc(p.id)}</b> <span class="badge ${STATUS_TONE[p.status] ?? ""}">${esc(p.status)}</span> <span class="mono">${esc(new Date(p.at).toLocaleString())}</span></div>${p.note ? `<p>${esc(p.note)}</p>` : ""}<ul>${(p.changes ?? []).map((ch) => `<li>${describeChange(ch)}</li>`).join("")}</ul></li>`)
        .join("")}</ul></div>`
    : "";
  return `${header}${kpis}${device}
    ${pal.error ? `<div class="toast error" style="position:static;margin:14px 0">${icon("alert")}<span>${esc(pal.error)}</span></div>` : ""}
    <div class="card"><h2>${icon("palette")} Palette${d.changes.length ? ` <span class="badge wait">preview with ${d.changes.length} change${d.changes.length > 1 ? "s" : ""}</span>` : ""}</h2>${swatchGrid(preview, pal.canPropose)}</div>
    <h2 class="section">${icon("vfx")} Glowing accents</h2><div class="accents">${accents}</div>
    ${editor}${proposals}`;
}

async function saveProposal() {
  if (state.saving) return;
  const sent = { changes: [...state.draft2.changes], note: state.draft2.note };
  state.saving = true;
  render();
  try {
    const res = await fetch("/api/palette/proposals", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sent) });
    const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!res.ok) {
      toast(`Not sent: ${body.error ?? res.statusText}`, "error");
    } else {
      toast(`Proposal ${body.id} sent`);
      const d = state.draft2;
      d.changes = d.changes.filter((c) => !sent.changes.includes(c));
      if (d.note === sent.note) d.note = "";
    }
  } catch {
    toast("Not sent: the dashboard could not be reached.", "error");
  }
  state.saving = false;
  state.palette = await getJson<PaletteState>("/api/palette");
  render();
}

document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement;
  const remove = target.closest<HTMLElement>("[data-remove-role]");
  if (remove) {
    upsert({ op: "remove", role: remove.dataset.removeRole, name: remove.dataset.removeName });
    return render();
  }
  const drop = target.closest<HTMLElement>("[data-drop-change]");
  if (drop) {
    state.draft2.changes.splice(Number(drop.dataset.dropChange), 1);
    return render();
  }
  const d = state.draft2;
  switch (target.closest<HTMLElement>("[data-action]")?.dataset.action) {
    case "pp-add":
      if (!d.name.trim()) return toast("Name the new colour first.", "error");
      d.changes.push({ op: "add", role: d.role || state.palette?.colours[0]?.role, name: d.name.trim(), hex: d.hex });
      d.name = "";
      return render();
    case "pp-reassign": {
      const value = d.target.trim();
      if (!value) return toast("Name an asset or a kind first.", "error");
      const known = state.palette?.accents ?? [];
      const isKind = known.some((a) => value in a.byKind);
      const isAsset = known.some((a) => a.assets.some((x) => x.asset === value));
      if (!isKind && !isAsset) return toast(`No asset or kind named ${value}.`, "error");
      d.changes.push({ op: "reassign", ...(isKind ? { kind: value } : { asset: value }), accent: d.accent || state.palette?.accents[0]?.name });
      d.target = "";
      return render();
    }
    case "pp-spread":
      if (!d.spread.trim()) return;
      d.changes.push({ op: "spread", text: d.spread.trim() });
      d.spread = "";
      return render();
    case "pp-save":
      return void saveProposal();
  }
});

document.addEventListener("input", (event) => {
  const t = event.target as HTMLInputElement;
  const d = state.draft2;
  const fields: Record<string, keyof typeof d> = { "pp-name": "name", "pp-hex": "hex", "pp-target": "target", "pp-spread": "spread", "pp-note": "note", "pp-role": "role", "pp-accent": "accent" };
  const key = fields[t.id];
  if (key && key !== "changes") (d as Record<string, unknown>)[key] = t.value;
});

document.addEventListener("change", (event) => {
  const t = event.target as HTMLInputElement;
  if (t.dataset.adjustName) {
    upsert({ op: "adjust", role: t.dataset.adjustRole, name: t.dataset.adjustName, hex: t.value });
    render();
  }
  if (t.dataset.accent) {
    upsert({ op: "accent", name: t.dataset.accent, hex: t.value });
    render();
  }
  if (t.id === "pp-role" || t.id === "pp-accent") (state.draft2 as Record<string, unknown>)[t.id === "pp-role" ? "role" : "accent"] = t.value;
});

const GB = 1024 ** 3;
const gb = (bytes: number) => `${(bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1)} GB`;
const share = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
const uptimeText = (seconds: number) => `${Math.floor(seconds / 86400)} d ${Math.floor((seconds % 86400) / 3600)} h`;

function spark(values: (number | null)[], tone: string): string {
  const points = values.map((v) => v ?? 0);
  if (points.length < 2) return "";
  const { line, area } = sparkPath(points.map((v) => Math.max(v, 0)).concat([]), 200, 40);
  return `<svg class="spark" viewBox="0 0 200 40" preserveAspectRatio="none" style="--tone:${tone}"><path class="area" d="${area}"/><path class="line" d="${line}"/></svg>`;
}

function meter(value: number, tone: string): string {
  return `<div class="bar"><i style="width:${Math.min(100, Math.max(0, value))}%;background:${tone}"></i></div>`;
}

function deviceView(compact: boolean): string {
  if (!state.summary?.device) return "";
  const d = state.device;
  if (!d || d.pending) return `<div class="card device-wait" style="margin-top:14px"><div class="label">${icon("gpu", "sm")} Device</div><p class="mono">Measuring…</p></div>`;
  const g = d.gpu;
  const memoryPct = share(d.memory.used, d.memory.total);
  const diskUsed = d.disk ? share(d.disk.total - d.disk.free, d.disk.total) : 0;
  const gpuLine = g.available
    ? `${g.utilisation ?? "?"} % · ${g.memoryUsed !== undefined && g.memoryTotal ? `${(g.memoryUsed / 1024).toFixed(1)} / ${(g.memoryTotal / 1024).toFixed(1)} GB` : ""}`
    : `${g.busy ? "in use" : "idle"} · metrics unavailable`;
  if (compact) {
    return `<a class="card device-row" href="/monitor" data-nav style="text-decoration:none;color:inherit;margin-top:14px">
      <span>${icon("gpu", "sm")} <b>GPU</b> ${esc(gpuLine)}</span>
      <span><b>CPU</b> ${d.cpu.overall} %${d.cpu.temperature !== undefined ? ` · ${Math.round(d.cpu.temperature)} °C` : ""}</span>
      <span><b>RAM</b> ${memoryPct} % of ${gb(d.memory.total)}</span>
      ${d.disk ? `<span><b>Disk</b> ${gb(d.disk.free)} free</span>` : ""}
      <span class="mono">up ${uptimeText(d.uptime)}</span></a>`;
  }
  const gpuCard = `<div class="card"><div class="label">${icon("gpu", "sm")} GPU ${g.name ? `<span class="mono">${esc(g.name)}</span>` : ""}</div>
    ${
      g.available
        ? `<div class="kpi">${g.utilisation ?? "?"}<small> % busy</small></div>${meter(g.utilisation ?? 0, "var(--ember)")}
           <div class="mono" style="margin-top:6px">VRAM ${g.memoryUsed !== undefined ? (g.memoryUsed / 1024).toFixed(1) : "?"} / ${g.memoryTotal !== undefined ? (g.memoryTotal / 1024).toFixed(1) : "?"} GB · ${g.temperature ?? "?"} °C · ${g.power !== undefined ? Math.round(g.power) : "?"} / ${g.powerLimit !== undefined ? Math.round(g.powerLimit) : "?"} W</div>
           ${spark(d.history.gpu, "var(--ember)")}`
        : `<div class="kpi">${g.busy ? "In use" : "Idle"}</div><div class="mono down" style="margin-top:6px">Metrics unavailable: ${esc(g.reason ?? "unknown")}</div>`
    }
    ${g.users.map((u) => `<div class="mono ellipsis" style="margin-top:6px" title="${esc(u.command)}">${u.pid} · ${esc(u.command)}</div>`).join("")}</div>`;
  const cpuCard = `<div class="card"><div class="label">${icon("chart", "sm")} CPU${d.cpu.temperature !== undefined ? ` <span class="mono">${d.cpu.temperature.toFixed(0)} °C</span>` : ""}</div>
    <div class="kpi">${d.cpu.overall}<small> % · ${d.cpu.cores.length} cores</small></div>
    <div class="cores">${d.cpu.cores.map((c, i) => `<i title="core ${i}: ${c} %" style="--load:${Math.min(100, c)}%"></i>`).join("")}</div>
    ${spark(d.history.cpu, "var(--arcane)")}</div>`;
  const memoryCard = `<div class="card"><div class="label">${icon("coverage", "sm")} Memory</div>
    <div class="kpi">${memoryPct}<small> % of ${gb(d.memory.total)}</small></div>${meter(memoryPct, "var(--moss)")}
    <div class="mono" style="margin-top:6px">${gb(d.memory.used)} used · swap ${gb(d.memory.swapUsed)} / ${gb(d.memory.swapTotal)}</div>
    ${spark(d.history.memory, "var(--moss)")}</div>`;
  const diskCard = d.disk
    ? `<div class="card"><div class="label">${icon("images", "sm")} Asset store disk</div>
      <div class="kpi">${gb(d.disk.free)}<small> free of ${gb(d.disk.total)}</small></div>${meter(diskUsed, diskUsed > 90 ? "var(--blood)" : "var(--gold)")}
      <div class="mono" style="margin-top:6px">${diskUsed} % used · up ${uptimeText(d.uptime)}</div></div>`
    : "";
  return `<h2 class="section">${icon("gpu")} Device</h2><div class="cards device">${gpuCard}${cpuCard}${memoryCard}${diskCard}</div>`;
}

function danglingTag(text: string): string | undefined {
  const pieces = text.split(/(?:^|\s)@(\w+)/);
  for (let i = pieces.length - 2; i >= 1; i -= 2) {
    const after = pieces.slice(i + 1).filter((_, n) => n % 2 === 0);
    if (!/[\p{L}\p{N}]/u.test(after.join(" "))) return pieces[i];
  }
  return undefined;
}

const viewTags = (text: string) => [...text.matchAll(/(^|\s)@(\w+)/g)].map((m) => m[2].toLowerCase());

function updateTagHints() {
  const field = document.getElementById("comment-text") as HTMLTextAreaElement | null;
  const help = document.getElementById("tag-help");
  const menu = document.getElementById("tag-menu");
  const item = currentItem();
  if (!field || !help || !menu || !item) return;
  const views = Object.keys(item.views);
  const written = [...new Set(viewTags(field.value))];
  const caret = field.selectionStart ?? field.value.length;
  const typing = /(^|\s)@(\w*)$/.exec(field.value.slice(0, caret));
  const typed = typing && !/^\w/.test(field.value.slice(caret)) ? typing[2].toLowerCase() : undefined;
  const unknown = written.filter((t) => !views.includes(t) && !(t === typed && views.some((v) => v.startsWith(t))));
  const tags = written.filter((t) => views.includes(t));
  for (const button of document.querySelectorAll<HTMLElement>(".views .view")) button.classList.toggle("tagged", tags.includes(button.dataset.view ?? ""));
  const dangling = document.activeElement === field ? undefined : danglingTag(field.value);
  help.innerHTML = unknown.length
    ? `<span class="down">${icon("alert", "sm")}<span>Unknown ${unknown.map((t) => `@${esc(t)}`).join(", ")}: this asset has ${views.map((v) => `@${esc(v)}`).join(" ")}</span></span>`
    : dangling
      ? `<span class="down">${icon("alert", "sm")}<span>@${esc(dangling)} needs text after it</span></span>`
      : tags.length
      ? `${icon("comment", "sm")}<span>For ${tags.map((t) => `<b>${esc(t)}</b>`).join(", ")}${field.value.split(/(?:^|\s)@\w+/)[0].trim() ? ", and the text before the first tag for the whole asset" : ""}</span>`
      : `${icon("comment", "sm")}<span>Applies to the whole asset. Type @ to name a view, or click a thumbnail.</span>`;
  const options = typing ? views.filter((v) => v.startsWith(typing[2].toLowerCase())) : [];
  menu.hidden = !options.length || document.activeElement !== field;
  menu.innerHTML = options
    .map((v, i) => `<button class="tag-option ${i === 0 ? "on" : ""}" data-tag="${esc(v)}" tabindex="-1"><img src="${img(item.views[v].path)}" alt="">@${esc(v)}</button>`)
    .join("");
}

function insertTag(view: string, completing: boolean) {
  const field = document.getElementById("comment-text") as HTMLTextAreaElement | null;
  if (!field) return;
  const text = field.value;
  const caret = completing ? (field.selectionStart ?? text.length) : Math.min(state.caret || text.length, text.length);
  let start = caret;
  if (completing) {
    const typing = /(^|\s)@(\w*)$/.exec(text.slice(0, caret));
    if (typing) start = caret - typing[2].length - 1;
  }
  const lead = start > 0 && !/\s$/.test(text.slice(0, start)) ? " " : "";
  const tag = `${lead}@${view} `;
  field.value = text.slice(0, start) + tag + text.slice(caret);
  draft().text = field.value;
  state.caret = start + tag.length;
  if (!completing) render();
  const live = document.getElementById("comment-text") as HTMLTextAreaElement;
  live.focus();
  live.setSelectionRange(state.caret, state.caret);
  updateTagHints();
}

document.addEventListener(
  "keydown",
  (event) => {
    const menu = document.getElementById("tag-menu");
    if (!(event.target instanceof HTMLTextAreaElement) || event.target.id !== "comment-text" || !menu || menu.hidden) return;
    const options = [...menu.querySelectorAll<HTMLElement>("[data-tag]")];
    const current = Math.max(0, options.findIndex((o) => o.classList.contains("on")));
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const next = (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      options.forEach((o, i) => o.classList.toggle("on", i === next));
    } else if ((event.key === "Enter" && !event.ctrlKey && !event.metaKey) || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      insertTag(options[current].dataset.tag ?? "", true);
    } else if (event.key === "Escape") {
      event.stopPropagation();
      menu.hidden = true;
    }
  },
  true,
);

document.addEventListener("selectionchange", () => {
  const field = document.activeElement;
  if (field instanceof HTMLTextAreaElement && field.id === "comment-text") {
    state.caret = field.selectionStart;
    updateTagHints();
  }
});

document.addEventListener("focusout", (event) => {
  if (event.target instanceof HTMLTextAreaElement && event.target.id === "comment-text") setTimeout(updateTagHints);
});
