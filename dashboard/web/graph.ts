import { estimateText, type RunEstimate } from "./estimate.ts";
import { CHIP_ORDER, type ChipState, cannotRun, chipText } from "./states.ts";

export type NodeState = ChipState;
export type GraphAsset = {
  asset: string;
  kind: string;
  batch: string;
  round: string;
  stage: string;
  state: NodeState;
  detail: string;
  ready: boolean;
  url: string;
  picture?: string;
  percent?: number;
  ahead?: number;
};
export type GraphAgent = { name: string; role: string; agentState: string; phase: string };
export type GraphNodeData = {
  id: string;
  label: string;
  kind: "stage" | "user gate" | "rented batch";
  runs: "local" | "rental";
  stage?: string;
  gate?: string;
  rank: number;
  planned: boolean;
  counts: Record<NodeState, number>;
  blocked: string[];
  assets: GraphAsset[];
  percent?: number;
  slots?: number;
  agents: GraphAgent[];
  estimate?: RunEstimate;
  links: { review: string; runs: string; gate?: string };
};
export type GraphData = { nodes: GraphNodeData[]; edges: { from: string; to: string }[] };

type View = { x: number; y: number; k: number };
type Box = { x: number; y: number; w: number; h: number };
type Pill = { state: NodeState; text: string; w: number };

const NODE_W = 232;
const COL_GAP = 84;
const ROW_GAP = 28;
const PAD = 40;
const MIN_NODE_H = 66;
const PILL_H = 20;
const PILL_GAP = 6;
const ROW_H = 24;
const CHAR_W = 6.3;
const MIN_K = 0.15;
const MAX_K = 3;
const READABLE_K = 0.9;
const PAN_PX = 80;
const ZOOM_STEP = 1.25;
const DRAG_PX = 4;
const KIND_LABEL = { stage: "stage", "user gate": "your gate", "rented batch": "rented batch" } as const;

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clip = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text);
const textWidth = (text: string) => Math.ceil(text.length * CHAR_W);

function pillsOf(node: GraphNodeData): Pill[][] {
  const rows: Pill[][] = [[]];
  let used = 0;
  for (const state of CHIP_ORDER.filter((name) => node.counts[name] > 0)) {
    const text = chipText(state, node.counts[state], node.percent);
    const w = textWidth(text) + 16;
    if (used + w > NODE_W - 28 && rows.at(-1)?.length) {
      rows.push([]);
      used = 0;
    }
    rows.at(-1)?.push({ state, text, w });
    used += w + PILL_GAP;
  }
  return rows.filter((row) => row.length);
}

const heightOf = (node: GraphNodeData) =>
  MIN_NODE_H - 10 + pillsOf(node).length * ROW_H + (node.agents.length ? ROW_H : 0) + (node.estimate ? ROW_H : 0) + 10;

function describe(node: GraphNodeData): string {
  const counts = CHIP_ORDER.filter((state) => node.counts[state] > 0).map((state) =>
    chipText(state, node.counts[state], node.percent),
  );
  const agents = node.agents.length ? `${node.agents.length} ${node.agents.length === 1 ? "agent" : "agents"}.` : "";
  const blocked = node.blocked.length ? `Blocked: ${node.blocked.join("; ")}.` : "";
  return [
    `${node.label}, ${node.planned ? "planned, " : ""}${KIND_LABEL[node.kind]}, runs ${node.runs === "rental" ? "on a rental" : "locally"}:`,
    `${counts.length ? counts.join(", ") : node.planned ? "no batch runs it yet" : "nothing yet"}.`,
    blocked,
    agents,
    node.estimate ? `Estimate: ${estimateText(node.estimate)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

type Layout = { boxes: Map<string, Box>; width: number; height: number };
let layout: Layout = { boxes: new Map(), width: 0, height: 0 };

function place(data: GraphData): Layout {
  const columns = new Map<number, GraphNodeData[]>();
  for (const node of data.nodes) columns.set(node.rank, [...(columns.get(node.rank) ?? []), node]);
  const heights = [...columns.values()].map(
    (nodes) => nodes.reduce((sum, node) => sum + heightOf(node), 0) + ROW_GAP * (nodes.length - 1),
  );
  const tallest = Math.max(0, ...heights);
  const boxes = new Map<string, Box>();
  for (const [rank, nodes] of columns) {
    let y = PAD + (tallest - (nodes.reduce((sum, node) => sum + heightOf(node), 0) + ROW_GAP * (nodes.length - 1))) / 2;
    for (const node of nodes) {
      const h = heightOf(node);
      boxes.set(node.id, { x: PAD + rank * (NODE_W + COL_GAP), y, w: NODE_W, h });
      y += h + ROW_GAP;
    }
  }
  const ranks = Math.max(-1, ...columns.keys()) + 1;
  return {
    boxes,
    width: PAD * 2 + Math.max(0, ranks) * NODE_W + Math.max(0, ranks - 1) * COL_GAP,
    height: PAD * 2 + tallest,
  };
}

function edgeMarkup(from: Box, to: Box, key: string, hot: boolean): string {
  const [x1, y1] = [from.x + from.w, from.y + from.h / 2];
  const [x2, y2] = [to.x, to.y + to.h / 2];
  const reach = Math.max(24, (x2 - x1) / 2);
  return `<path class="graph-edge${hot ? " hot" : ""}" data-edge="${esc(key)}" d="M${x1} ${y1} C${x1 + reach} ${y1} ${x2 - reach} ${y2} ${x2} ${y2}" marker-end="url(#graph-arrow)"/>`;
}

function nodeMarkup(node: GraphNodeData, box: Box, selected: boolean): string {
  const where = node.runs === "rental" ? "rental" : "local";
  const whereW = textWidth(where) + 14;
  const rows = pillsOf(node);
  const pills = rows
    .map((row, line) => {
      let x = 14;
      return row
        .map((pill) => {
          const at = x;
          x += pill.w + PILL_GAP;
          return `<g class="pill s-${pill.state}" data-count="${pill.state}" data-state="${pill.state}" transform="translate(${at} ${MIN_NODE_H - 12 + line * ROW_H})"><rect width="${pill.w}" height="${PILL_H}" rx="10"/><text x="${pill.w / 2}" y="14" text-anchor="middle">${esc(pill.text)}</text></g>`;
        })
        .join("");
    })
    .join("");
  const chips = node.agents.length
    ? (() => {
        let x = 14;
        const y = MIN_NODE_H - 12 + rows.length * ROW_H;
        const shown = node.agents.slice(0, 2).map((agent) => {
          const text = `◆ ${clip(agent.name, 12)}`;
          const w = textWidth(text) + 14;
          const at = x;
          x += w + PILL_GAP;
          return `<g class="agent-chip a-${esc(agent.agentState || "idle")}" data-agent="${esc(agent.name)}" transform="translate(${at} ${y})"><title>${esc(`${agent.name}: ${agent.role || "agent"}, ${agent.agentState || agent.phase || "idle"}`)}</title><rect width="${w}" height="${PILL_H}" rx="4"/><text x="7" y="14">${esc(text)}</text></g>`;
        });
        const more = node.agents.length - 2;
        return shown.join("") + (more > 0 ? `<text class="agent-more" x="${x}" y="${y + 14}">+${more}</text>` : "");
      })()
    : "";
  const estimateY = MIN_NODE_H + 2 + (rows.length + (node.agents.length ? 1 : 0)) * ROW_H;
  const estimate = node.estimate
    ? `<text class="node-estimate" data-estimate x="14" y="${estimateY}"><title>${esc(estimateText(node.estimate))}</title>${esc(clip(estimateText(node.estimate), 36))}</text>`
    : "";
  const reason = node.blocked.length
    ? `<text class="node-reason" x="14" y="44">${esc(clip(`Blocked: ${node.blocked[0]}${node.blocked.length > 1 ? ` (+${node.blocked.length - 1})` : ""}`, 33))}</text>`
    : "";
  return `<g class="graph-node w-${where}${node.planned ? " planned" : ""}${selected ? " selected" : ""}${node.blocked.length ? " has-reason" : ""}${cannotRun(node.counts) ? " greyed" : ""}" data-node="${esc(node.id)}" data-where="${where}" data-planned="${node.planned}" role="button" tabindex="0" aria-pressed="${selected}" aria-label="${esc(describe(node))}" transform="translate(${box.x} ${box.y})">
    <title>${esc(node.blocked.length ? `${node.label}. Blocked: ${node.blocked.join("; ")}` : node.label)}</title>
    <rect class="node-box" width="${box.w}" height="${box.h}" rx="10"/>
    <text class="node-label" x="14" y="24">${esc(clip(node.label, 22))}</text>
    <g class="where" transform="translate(${NODE_W - 14 - whereW} 9)"><rect width="${whereW}" height="${PILL_H}" rx="10"/><text x="${whereW / 2}" y="14" text-anchor="middle">${where}</text></g>
    <text class="node-kind" x="14" y="44">${node.planned ? "planned · " : ""}${KIND_LABEL[node.kind]}</text>${reason}
    ${pills}${chips}${estimate}
  </g>`;
}

export function graphTools(): string {
  return `<div class="graph-tools" role="group" aria-label="Zoom the graph">
    <button class="btn ghost" data-action="graph-zoom-in" aria-label="Zoom in">+ Zoom in</button>
    <button class="btn ghost" data-action="graph-zoom-out" aria-label="Zoom out">− Zoom out</button>
    <button class="btn ghost" data-action="graph-fit" aria-label="Fit">Fit</button>
  </div>`;
}

export function graphMarkup(data: GraphData, selected: string | undefined): string {
  layout = place(data);
  const { boxes } = layout;
  const hot = (from: string, to: string) => selected === from || selected === to;
  const edges = data.edges.flatMap((edge) => {
    const [from, to] = [boxes.get(edge.from), boxes.get(edge.to)];
    return from && to ? [edgeMarkup(from, to, `${edge.from}>${edge.to}`, hot(edge.from, edge.to))] : [];
  });
  const nodes = data.nodes.flatMap((node) => {
    const box = boxes.get(node.id);
    return box ? [nodeMarkup(node, box, node.id === selected)] : [];
  });
  return `<div class="graph-canvas" id="graph-canvas" tabindex="0" role="group" aria-label="Step graph. Plus and minus zoom, 0 fits, arrow keys pan, Tab moves between steps, Enter opens one.">
    <svg width="100%" height="100%" viewBox="0 0 ${layout.width} ${layout.height}">
      <defs><marker id="graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path class="graph-arrow" d="M0 0 L10 5 L0 10z"/></marker></defs>
      ${edges.join("")}${nodes.join("")}
    </svg>
  </div>`;
}

let view: View | undefined;
const canvas = () => document.querySelector<HTMLElement>(".graph-canvas");
const sizeOf = (el: HTMLElement) => ({ w: el.clientWidth, h: el.clientHeight });

function fitted(el: HTMLElement): View {
  const { w, h } = sizeOf(el);
  const k = Math.min(1, Math.max(READABLE_K, Math.min(w / layout.width, h / layout.height)));
  return {
    k,
    x: layout.width * k > w ? 0 : (layout.width - w / k) / 2,
    y: layout.height * k > h ? 0 : (layout.height - h / k) / 2,
  };
}

const within = (at: number, content: number, seen: number) =>
  content > seen ? Math.min(Math.max(at, 0), content - seen) : Math.min(Math.max(at, content - seen), 0);

const bounded = (at: View, seenW: number, seenH: number): View => ({
  ...at,
  x: within(at.x, layout.width, seenW),
  y: within(at.y, layout.height, seenH),
});

export function applyView() {
  const el = canvas();
  const svg = el?.querySelector("svg");
  if (!el || !svg || !el.clientWidth || !el.clientHeight || !layout.boxes.size) return;
  const { w, h } = sizeOf(el);
  const start = view ?? fitted(el);
  view = bounded(start, w / start.k, h / start.k);
  svg.setAttribute("viewBox", `${view.x} ${view.y} ${w / view.k} ${h / view.k}`);
}

function zoomBy(factor: number, at?: { x: number; y: number }) {
  const el = canvas();
  if (!el || !view) return;
  const { w, h } = sizeOf(el);
  const [cx, cy] = [at?.x ?? w / 2, at?.y ?? h / 2];
  const k = Math.min(MAX_K, Math.max(MIN_K, view.k * factor));
  view = { k, x: view.x + cx / view.k - cx / k, y: view.y + cy / view.k - cy / k };
  applyView();
}

function panBy(dx: number, dy: number) {
  if (!view) return;
  view = { ...view, x: view.x + dx / view.k, y: view.y + dy / view.k };
  applyView();
}

function fit() {
  const el = canvas();
  if (!el) return;
  view = fitted(el);
  applyView();
}

function reveal(id: string) {
  const el = canvas();
  const box = layout.boxes.get(id);
  if (!el || !view || !box) return;
  const { w, h } = sizeOf(el);
  const [vw, vh] = [w / view.k, h / view.k];
  const inside = box.x >= view.x && box.y >= view.y && box.x + box.w <= view.x + vw && box.y + box.h <= view.y + vh;
  if (inside) return;
  view = { ...view, x: box.x + box.w / 2 - vw / 2, y: box.y + box.h / 2 - vh / 2 };
  applyView();
}

const nodeOf = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<SVGGElement>(".graph-node") : null;

export function initGraph(select: (id: string) => void) {
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const action = target?.closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "graph-zoom-in") return zoomBy(ZOOM_STEP);
    if (action === "graph-zoom-out") return zoomBy(1 / ZOOM_STEP);
    if (action === "graph-fit") return fit();
    const node = nodeOf(event.target);
    if (node?.dataset.node && !dragged) select(node.dataset.node);
  });

  document.addEventListener("keydown", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest(".graph-canvas") || event.ctrlKey || event.metaKey || event.altKey) return;
    const node = nodeOf(target);
    if (node && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      if (node.dataset.node) select(node.dataset.node);
      return;
    }
    const pan: Record<string, [number, number]> = {
      ArrowLeft: [-PAN_PX, 0],
      ArrowRight: [PAN_PX, 0],
      ArrowUp: [0, -PAN_PX],
      ArrowDown: [0, PAN_PX],
    };
    if (event.key === "+" || event.key === "=") zoomBy(ZOOM_STEP);
    else if (event.key === "-" || event.key === "_") zoomBy(1 / ZOOM_STEP);
    else if (event.key === "0") fit();
    else if (!node && pan[event.key]) panBy(...pan[event.key]);
    else return;
    event.preventDefault();
  });

  document.addEventListener("focusin", (event) => {
    const id = nodeOf(event.target)?.dataset.node;
    if (id) reveal(id);
  });

  document.addEventListener(
    "wheel",
    (event) => {
      const el = event.target instanceof Element ? event.target.closest<HTMLElement>(".graph-canvas") : null;
      if (!el) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomBy(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      });
    },
    { passive: false },
  );

  const pointers = new Map<number, { x: number; y: number }>();
  let dragged = false;
  let origin = { x: 0, y: 0 };
  let pinch = 0;
  const gap = () => {
    const [a, b] = [...pointers.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  document.addEventListener("pointerdown", (event) => {
    const el = event.target instanceof Element ? event.target.closest<HTMLElement>(".graph-canvas") : null;
    if (!el) return;
    if (!pointers.size) dragged = false;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    origin = { x: event.clientX, y: event.clientY };
    pinch = gap();
  });
  document.addEventListener("pointermove", (event) => {
    const last = pointers.get(event.pointerId);
    const el = canvas();
    if (!last || !el) return;
    const now = { x: event.clientX, y: event.clientY };
    if (!dragged && Math.hypot(now.x - origin.x, now.y - origin.y) < DRAG_PX && pointers.size < 2) return;
    if (!dragged) el.setPointerCapture(event.pointerId);
    dragged = true;
    pointers.set(event.pointerId, now);
    if (pointers.size === 2) {
      const next = gap();
      const rect = el.getBoundingClientRect();
      const [a, b] = [...pointers.values()];
      if (pinch && next) zoomBy(next / pinch, { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top });
      pinch = next;
    } else panBy(last.x - now.x, last.y - now.y);
  });
  const release = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    pinch = gap();
  };
  document.addEventListener("pointerup", release);
  document.addEventListener("pointercancel", release);
  window.addEventListener("resize", applyView);
}
