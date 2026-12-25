import type { PipelineStage } from "../../core/src/pipeline.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import {
  type GraphNode,
  type NodeCounts,
  type NodeState,
  noStates,
  STATE_ORDER,
  workflowGraph as graphOf,
} from "../../core/src/workflow-graph.ts";
import type { Config } from "./config.ts";
import type { inbox } from "./inbox.ts";
import { newestPicture, Refused, reviewState } from "./review.ts";
import { pipelineSpec, reportOf, workflowGraph } from "./steps.ts";

const PLACE_OF_LANE = { home: "local-gpu", rented: "rented-gpu", cpu: "local-cpu" } as const;
const OUTSIDE = "outside:";
const OUTSIDE_STEP = `${OUTSIDE}step:`;
const PICTURES_SHOWN = 3;
const VIEWS_SHOWN = 4;

type Place = NonNullable<PipelineStage["place"]>;
type OutsideStage = { label: string; steps: string[]; place?: Place };
type TrackNode = Pick<GraphNode, "id" | "counts" | "blocked" | "percent" | "slots" | "silent_since" | "planned"> & {
  assets: { asset: string; state: NodeState }[];
};
type Lane = { id: string; label: string; place: keyof typeof PLACE_OF_LANE };
type Row<Node extends TrackNode> = { id: string; outside?: OutsideStage; nodes: Node[] };

export type TrackRow = {
  id: string;
  outside?: OutsideStage;
  counts: NodeCounts;
  blocked: string[];
  assets: number;
  percent?: number;
  slots?: number;
  silent_since?: string;
};
export type Track = { rows: TrackRow[]; running: number; blocked: number; finished: number };

const isShown = (stage: PipelineStage) => stage.board !== false;

function shownAtOrBefore(stages: PipelineStage[], id: string | undefined): PipelineStage | undefined {
  const at = stages.findIndex((stage) => stage.id === id);
  if (at < 0) return undefined;
  return stages.slice(0, at + 1).findLast(isShown) ?? stages.slice(at).find(isShown);
}

function placeOutside(node: GraphNode, lane: Lane | undefined): { place?: Place } {
  if (lane) return { place: PLACE_OF_LANE[lane.place] };
  return node.runs === "rental" ? { place: "rented-gpu" } : {};
}

function rowsOf<Node extends TrackNode>(
  config: Config,
  graph: GraphNode[],
  nodeOf: (node: GraphNode) => Node,
): Row<Node>[] {
  const { stages } = pipelineOf(config.store, config.project).pipeline;
  const lanes = new Map(pipelineSpec(config).lanes.map((lane) => [lane.id, lane]));
  const rows = new Map<string, Row<Node>>(stages.filter(isShown).map(({ id }) => [id, { id, nodes: [] }]));
  for (const node of graph) {
    const lane = node.lane ? lanes.get(node.lane) : undefined;
    const stage = shownAtOrBefore(stages, node.kind === "user gate" ? node.gate : lane?.id);
    const id = stage?.id ?? (lane ? `${OUTSIDE}${lane.id}` : `${OUTSIDE_STEP}${node.id}`);
    const label = lane?.label ?? config.steps.labels[node.stage ?? ""] ?? node.label;
    const row = rows.get(id) ?? { id, outside: { label, steps: [], ...placeOutside(node, lane) }, nodes: [] };
    if (row.outside && node.stage && !row.outside.steps.includes(node.stage)) row.outside.steps.push(node.stage);
    row.nodes.push(nodeOf(node));
    rows.set(id, row);
  }
  const drawn = [...rows.values()].filter(({ outside, nodes }) => !outside || nodes.some(({ planned }) => !planned));
  const isOwnStep = ({ id }: Row<Node>) => id.startsWith(OUTSIDE_STEP);
  return [...drawn.filter(isOwnStep), ...drawn.filter((row) => !isOwnStep(row))];
}

const assetsAt = <Node extends TrackNode>({ nodes }: Row<Node>): Node["assets"] =>
  [...new Map(nodes.flatMap(({ assets }) => assets.map((asset) => [asset.asset, asset] as const))).values()].sort(
    (a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state),
  );

const finishedIn = <Node extends TrackNode>(rows: Row<Node>[]): Node["assets"] => {
  const last = rows.findLast(({ outside }) => !outside);
  return last ? assetsAt(last).filter(({ state }) => state === "done") : [];
};

const uniqueIn = (rows: Row<TrackNode>[], wanted: NodeState) =>
  new Set(rows.flatMap((row) => assetsAt(row).flatMap(({ asset, state }) => (state === wanted ? [asset] : [])))).size;

function countsOf(nodes: TrackNode[]): NodeCounts {
  const counts = noStates();
  for (const node of nodes) for (const state of STATE_ORDER) counts[state] += node.counts[state];
  return counts;
}

function trackRow(row: Row<TrackNode>): TrackRow {
  const { id, outside, nodes } = row;
  const percents = nodes.flatMap(({ percent }) => (percent === undefined ? [] : [percent]));
  const slots = Math.max(0, ...nodes.map((node) => node.slots ?? 0));
  const [silentSince] = nodes.flatMap((node) => node.silent_since ?? []).sort();
  return {
    id,
    ...(outside ? { outside } : {}),
    counts: countsOf(nodes),
    blocked: [...new Set(nodes.flatMap(({ blocked }) => blocked))],
    assets: assetsAt(row).length,
    ...(percents.length ? { percent: Math.round(percents.reduce((a, b) => a + b, 0) / percents.length) } : {}),
    ...(slots ? { slots } : {}),
    ...(silentSince ? { silent_since: silentSince } : {}),
  };
}

const trackOfRows = (rows: Row<TrackNode>[]): Track => ({
  rows: rows.map(trackRow),
  running: uniqueIn(rows, "running"),
  blocked: uniqueIn(rows, "blocked"),
  finished: finishedIn(rows).length,
});

export const trackOf = (config: Config): Track & { pipelineVersion: number } => ({
  pipelineVersion: pipelineOf(config.store, config.project).version,
  ...trackOfRows(rowsOf(config, graphOf(reportOf(config), pipelineSpec(config)).nodes, (node) => node)),
});

type Review = ReturnType<typeof reviewState>;

function viewsOf(review: Review, asset: string): [view: string, path: string][] {
  const drawn = [
    ...review.toReview,
    ...review.approved,
    ...review.commented,
    ...review.openFindings,
    ...review.waitingQa,
  ].findLast((item) => item.asset === asset);
  return Object.entries(drawn?.views ?? {}).map(([view, { path }]) => [view, path]);
}

export function nextDecisionOf(config: Config, { groups }: ReturnType<typeof inbox>, review: Review) {
  const group = groups.find(({ items }) => items.length);
  const item = group?.items[0];
  if (!group || !item) return undefined;
  const views = viewsOf(review, item.asset);
  const picture = views[0]?.[1] ?? newestPicture(config, item.asset);
  return {
    asset: item.asset,
    round: item.round,
    label: group.label,
    views: views.slice(0, VIEWS_SHOWN).map(([view, path]) => ({ view, path })),
    ...(picture ? { picture } : {}),
  };
}

type FullGraph = ReturnType<typeof workflowGraph>;
type FullNode = FullGraph["nodes"][number];

function rowsWithDetails(config: Config, full: FullGraph) {
  const details = new Map(full.nodes.map((node) => [node.id, node]));
  const { nodes } = graphOf(reportOf(config), pipelineSpec(config));
  return rowsOf(config, nodes, ({ id }) => details.get(id) as FullNode);
}

function shortGraph(config: Config) {
  const full = workflowGraph(config, () => undefined);
  const rows = rowsWithDetails(config, full);
  let review: Review | undefined;
  const reviewedPictureOf = (asset: string) => {
    review ??= reviewState(config);
    return viewsOf(review, asset)[0]?.[1];
  };
  const pictureOf = (asset: string) => newestPicture(config, asset) ?? reviewedPictureOf(asset);
  const drawn = ({ asset, url }: FullNode["assets"][number]) => {
    const picture = pictureOf(asset);
    return { asset, url, ...(picture ? { picture } : {}) };
  };
  const track = trackOfRows(rows);
  return {
    ...full,
    nodes: full.nodes.map((node) => ({ ...node, assets: [], links: { ...node.links, review: "" } })),
    track: {
      ...track,
      rows: track.rows.map((row, at) => {
        const { nodes } = rows[at] as Row<FullNode>;
        return {
          ...row,
          nodes: nodes.map(({ id }) => id),
          first: assetsAt({ id: row.id, nodes }).slice(0, PICTURES_SHOWN).map(drawn),
        };
      }),
      firstFinished: finishedIn(rows).slice(0, PICTURES_SHOWN).map(drawn),
    },
  };
}

function wholeNode(config: Config, id: string) {
  const node = workflowGraph(config).nodes.find((candidate) => candidate.id === id);
  if (!node) throw new Refused(404, `no step ${id} in this project's graph`);
  return node;
}

function wholeRow(config: Config, id: string) {
  const row = rowsWithDetails(
    config,
    workflowGraph(config, () => undefined),
  ).find((candidate) => candidate.id === id);
  if (!row) throw new Refused(404, `no stage ${id} on this project's track`);
  return { id, assets: assetsAt(row).map(({ asset }) => asset) };
}

export function graphAsked(config: Config, query: URLSearchParams) {
  const node = query.get("node");
  const row = query.get("row");
  if (node !== null) return wholeNode(config, node);
  if (row !== null) return wholeRow(config, row);
  return query.has("short") ? shortGraph(config) : workflowGraph(config);
}
