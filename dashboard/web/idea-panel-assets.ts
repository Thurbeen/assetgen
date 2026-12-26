import { TYPE_LABEL } from "./asset-types.ts";
import { copyText } from "./clipboard.ts";
import { assetsOf, isWanted, PERSON, type Tile } from "./idea-assets.ts";
import { blockedBy, type Idea, ideaOf, ideas, loadIdeas, redraw, write } from "./idea-library.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { readShared } from "./requests.ts";

export type Notify = (message: string, tone?: string, action?: { label: string; run: () => void }) => void;

const ASSETS_SHOWN = 4;
const SECTION = "idea-assets-section";

let base = "";
let notify: Notify = () => {};
let projectName: string | undefined;
const openLists = new Set<string>();

export function initPanelAssets(options: { base: string; toast: Notify }) {
  ({ base, toast: notify } = options);
}

const projectId = () => decodeURIComponent(base.slice("/p/".length));

export async function loadProjectName(): Promise<boolean> {
  if (projectName !== undefined) return false;
  const res = await readShared(`${base}/api/projects`);
  if (!res.ok) return false;
  const { projects } = (await res.json()) as { projects: { id: string; name: string }[] };
  projectName = projects.find(({ id }) => id === projectId())?.name;
  return projectName !== undefined;
}

const sentenceOf = ({ short, title }: Idea) => `Idea ${short} "${title}" in project ${projectName ?? projectId()}: `;
const sentenceOfAsset = (asset: string, { short }: Idea) => `Asset ${asset} (from idea ${short}): `;

async function copy(sentence: string, next = "finish the sentence") {
  if (await copyText(sentence)) notify(`Copied: paste it in the chat and ${next}`);
  else notify("The browser refused the copy", "error");
}

export const copyToAddIdeas = () => void copy(`Add ideas to project ${projectName ?? projectId()}: `);

export const directionChangeExample = () =>
  `Change the direction of project ${projectName ?? projectId()}: warmer palette, no outlines`;
export const copyDirectionChange = () =>
  void copy(directionChangeExample(), "put your own change in place of the example");

export const copyAboutDirection = (version: number) =>
  void copy(`Direction ${version} in project ${projectName ?? projectId()}: `);

const linksTo = (asset: string) =>
  ideas()
    .filter(({ used_by: used }) => used?.links?.some((link) => link.asset === asset))
    .map(({ id }) => id);

function takeAway(id: string, asset: string) {
  const idea = ideaOf(id);
  if (!idea?.used_by) return;
  const { directions, assets, links = [] } = idea.used_by;
  idea.used_by = {
    directions,
    assets: assets.filter((name) => name !== asset),
    links: links.filter((link) => link.asset !== asset),
  };
}

function putBack(id: string, asset: string, by: string) {
  takeAway(id, asset);
  const idea = ideaOf(id);
  if (!idea) return;
  const { directions = [], assets = [], links = [] } = idea.used_by ?? {};
  idea.used_by = { directions, assets: [...assets, asset], links: [...links, { asset, by }] };
}

async function linkAgain(id: string, asset: string) {
  await loadIdeas().catch(() => false);
  const entries = [...new Set([...linksTo(asset), id])];
  const { body, why } = await write("/api/asset/link", { links: [{ asset, entries }] });
  if (body) for (const entry of entries) putBack(entry, asset, PERSON);
  else notify(why, "error");
  redraw();
}

async function unlink({ id, title, used_by: used }: Idea, asset: string) {
  const link = used?.links?.find((one) => one.asset === asset);
  if (!link) return;
  if (blockedBy()) return notify(blockedBy(), "error");
  takeAway(id, asset);
  redraw();
  document.getElementById(SECTION)?.focus({ preventScroll: true });
  const { body, why } = await write("/api/asset/unlink", { asset, entries: [id] });
  if (body)
    return notify(`${asset} is no longer linked to ${title}.`, "", {
      label: "Undo",
      run: () => void linkAgain(id, asset),
    });
  putBack(id, asset, link.by);
  redraw();
  notify(why, "error");
}

export function handlePanelAssetsAction(action: string | undefined, idea: Idea, asset: string): boolean {
  if (action === "idea-copy") void copy(asset ? sentenceOfAsset(asset, idea) : sentenceOf(idea));
  else if (action === "idea-unlink") void unlink(idea, asset);
  else if (action === "idea-assets-more") {
    if (!openLists.delete(idea.id)) openLists.add(idea.id);
    redraw();
  } else return false;
  return true;
}

const icon = (key: "copy") => `<svg class="ic sm" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;

export const copyForTheChat = (action = "idea-copy", value: string | number = "") =>
  `<button type="button" class="btn idea-chat" data-action="${action}"${value === "" ? "" : ` data-value="${value}"`}>${icon("copy")} Copy for the chat</button>`;

function assetRow(tile: Tile, linked: boolean): string {
  const { name, href, picture, says, state, type, by } = tile;
  const wanted = isWanted(tile);
  const origin = by && by !== PERSON ? `by ${esc(by)}` : linked || wanted ? "" : "drawn from this idea";
  const control = linked
    ? `<button type="button" class="btn ghost idea-unlink" data-action="idea-unlink" data-value="${esc(name)}" aria-label="Not from this idea: ${esc(name)}">Not from this idea</button>`
    : "";
  return `<li class="${wanted ? "is-wanted" : ""}" data-asset="${esc(name)}"><a class="pic" data-nav href="${esc(href)}" aria-label="Open ${esc(name)}${wanted ? " on the asset list" : ""}">${picture}</a>
    <div><span class="asset-name">${esc(name)}</span>${says}<span class="idea-asset-facts">${state}${type ? `<span>${TYPE_LABEL[type]}</span>` : ""}</span>${origin ? `<span class="${by ? "idea-by" : "muted"}">${origin}</span>` : ""}${control}</div>
    <button type="button" class="btn ghost" data-action="idea-copy" data-value="${esc(name)}" aria-label="Copy ${esc(name)} for the chat" title="Copy for the chat">${icon("copy")}</button></li>`;
}

export function assetsFromIdea(idea: Idea): string {
  const tiles = assetsOf(idea);
  const linked = new Set(idea.used_by?.links?.map(({ asset }) => asset));
  const open = openLists.has(idea.id);
  const hidden = tiles.length - ASSETS_SHOWN;
  const more =
    hidden > 0
      ? `<button type="button" class="btn ghost" data-action="idea-assets-more" aria-expanded="${open}">${open ? "Show fewer" : `+${hidden} more`}</button>`
      : "";
  const list = tiles.length
    ? `<ul>${(open ? tiles : tiles.slice(0, ASSETS_SHOWN)).map((tile) => assetRow(tile, linked.has(tile.name))).join("")}</ul>${more}`
    : `<p class="muted">no asset yet</p>`;
  return `<section id="${SECTION}" class="idea-comes" aria-labelledby="idea-comes" tabindex="-1"><h3 id="idea-comes">Assets from this idea</h3>${list}</section>`;
}
