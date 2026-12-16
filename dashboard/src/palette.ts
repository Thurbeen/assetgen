import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { crc32 } from "node:zlib";
import type { Config, Palette } from "./config.ts";
import { coverageRows, readJson, records } from "./monitor.ts";
import { notifyAll, Refused, serialised, writeJsonAtomically } from "./review.ts";

const HEX = /^#[0-9a-f]{6}$/i;
const MAX_CHANGES = 50;
const MAX_TEXT = 500;

type Spread = {
  asset: string;
  kind: string;
  source: "drawn" | "planned";
  accent: string;
  round?: string;
  image?: string;
};
export type Proposal = {
  id: string;
  at: string;
  status: string;
  note: string;
  changes: Change[];
  notified?: Record<string, boolean>;
};
type Change = Record<string, string>;

function drawnAccents(config: Config): Map<string, Spread> {
  const drawn = new Map<string, Spread>();
  const dir = config.progress.manifests;
  if (!dir) return drawn;
  for (const file of globSync("*.json", { cwd: dir }).sort()) {
    const manifest = readJson<{ round?: unknown; assets?: unknown } | null>(join(dir, file), null);
    const round = typeof manifest?.round === "string" ? manifest.round : basename(file, ".json");
    for (const entry of records<{ id: string; accent: string; kind?: string }>(manifest?.assets, ["id", "accent"])) {
      const image = [
        join(entry.id, "work", round, "concept.png"),
        join(entry.id, "concept", round, "concept.png"),
      ].find((path) => existsSync(join(config.store, path)));
      drawn.set(entry.id, {
        asset: entry.id,
        kind: entry.kind ?? "other",
        source: "drawn",
        accent: entry.accent,
        round,
        image,
      });
    }
  }
  return drawn;
}

function accentByAsset(config: Config, palette: Palette): Map<string, Spread> {
  const kinds = new Map(coverageRows(config).map((row) => [row.id, row.kind]));
  const result = new Map<string, Spread>();
  for (const [asset, spread] of drawnAccents(config))
    result.set(asset, { ...spread, kind: kinds.get(asset) ?? spread.kind });
  if (palette.assign === "crc32" && palette.accents.length) {
    for (const [asset, kind] of kinds) {
      if (!result.has(asset))
        result.set(asset, {
          asset,
          kind,
          source: "planned",
          accent: palette.accents[crc32(asset) % palette.accents.length].name,
        });
    }
  }
  return result;
}

type ProposalsFile = { document: Record<string, unknown>; proposals: unknown[] };

function readProposals(path: string | undefined): ProposalsFile | { error: string } {
  if (!path || !existsSync(path)) return { document: { version: 1 }, proposals: [] };
  try {
    const document = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (document && Array.isArray(document.proposals)) return { document, proposals: document.proposals };
  } catch {}
  return {
    error: `${basename(path)} is not a valid proposals file: fix or move it; no proposal can be saved until then`,
  };
}

export function paletteState(config: Config) {
  const palette = config.palette;
  if (!palette) return { configured: false, colours: [], accents: [], proposals: [] };
  const assigned = [...accentByAsset(config, palette).values()];
  const accents = palette.accents.map((accent) => {
    const assets = assigned
      .filter((a) => a.accent === accent.name)
      .sort((a, b) => Number(b.source === "drawn") - Number(a.source === "drawn") || a.asset.localeCompare(b.asset));
    const byKind: Record<string, number> = {};
    for (const a of assets) byKind[a.kind] = (byKind[a.kind] ?? 0) + 1;
    return {
      ...accent,
      count: assets.length,
      byKind,
      assets: assets.map(({ asset, kind, source, round, image }) => ({ asset, kind, source, round, image })),
    };
  });
  const read = readProposals(palette.proposals);
  return {
    configured: true,
    canPropose: Boolean(palette.proposals),
    colours: palette.colours,
    accents,
    proposals:
      "error" in read
        ? []
        : records<Proposal>(read.proposals, ["id", "status"]).map((p) => ({
            ...p,
            note: typeof p.note === "string" ? p.note : "",
            changes: records<Change>(p.changes, ["op"]),
          })),
    error: "error" in read ? read.error : undefined,
  };
}

const text = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= MAX_TEXT ? value.trim() : undefined;

type Known = { assets: Set<string>; kinds: Set<string> };

function validChange(raw: unknown, palette: Palette, known: Known): Change {
  const c = (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const hex = typeof c.hex === "string" && HEX.test(c.hex) ? c.hex.toLowerCase() : undefined;
  const accentNames = palette.accents.map((a) => a.name);
  const swatch = (role: string, name: string) => {
    if (!palette.colours.some((colour) => colour.role === role && colour.name === name))
      bad(`${role} has no colour named ${name}`);
    return { role, name };
  };
  const bad = (why: string): never => {
    throw new Refused(400, `invalid change ${JSON.stringify(raw)}: ${why}`);
  };
  switch (c.op) {
    case "add":
      return {
        op: "add",
        role: text(c.role) ?? bad("needs a role"),
        name: text(c.name) ?? bad("needs a name"),
        hex: hex ?? bad("needs a #rrggbb colour"),
      };
    case "remove":
      return { op: "remove", ...swatch(text(c.role) ?? bad("needs a role"), text(c.name) ?? bad("needs a name")) };
    case "adjust": {
      const rename = text(c.rename);
      if (!hex && !rename) bad("needs a new colour or a new name");
      return {
        op: "adjust",
        ...swatch(text(c.role) ?? bad("needs a role"), text(c.name) ?? bad("needs a name")),
        ...(hex ? { hex } : {}),
        ...(rename ? { rename } : {}),
      };
    }
    case "accent": {
      const name = text(c.name) ?? bad("needs an accent name");
      if (!accentNames.includes(name)) bad("names an accent that is not in the palette");
      return { op: "accent", name, hex: hex ?? bad("needs a #rrggbb colour") };
    }
    case "reassign": {
      const accent = text(c.accent) ?? bad("needs an accent");
      if (!accentNames.includes(accent)) bad("names an accent that is not in the palette");
      const asset = text(c.asset);
      const kind = text(c.kind);
      if (!asset === !kind) bad("needs either an asset or a kind");
      if (asset && !known.assets.has(asset)) bad(`no asset named ${asset}`);
      if (kind && !known.kinds.has(kind)) bad(`no kind named ${kind}`);
      return { op: "reassign", accent, ...(asset ? { asset } : { kind: kind as string }) };
    }
    case "spread":
      return { op: "spread", text: text(c.text) ?? bad("needs a text") };
    default:
      return bad("op must be add, remove, adjust, accent, reassign or spread");
  }
}

const oneLine = (value: string) => value.split(/\s+/).filter(Boolean).join(" ");

export function proposalMessage(proposal: Proposal, file: string): string {
  return `Palette proposal ${proposal.id}: ${proposal.changes.length} change${proposal.changes.length === 1 ? "" : "s"}${proposal.note ? `. Note: ${oneLine(proposal.note)}` : ""}. Read it in ${basename(file)} and record its status there (proposed, sampled, accepted or rejected).`;
}

let lastId = 0;

function nextId(taken: Set<string>): string {
  do lastId = Math.max(lastId + 1, Date.now());
  while (taken.has(`pp-${lastId}`));
  return `pp-${lastId}`;
}

export async function recordProposal(config: Config, body: unknown): Promise<Proposal> {
  const palette = config.palette;
  const file = palette?.proposals;
  if (!palette || !file) throw new Refused(404, "no proposals file configured: set palette.proposals");
  const proposal = await serialised(async () => {
    const request = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as Record<
      string,
      unknown
    >;
    const rawChanges = Array.isArray(request.changes) ? request.changes : [];
    if (rawChanges.length > MAX_CHANGES) throw new Refused(400, `at most ${MAX_CHANGES} changes`);
    const rows = coverageRows(config);
    const known = { assets: new Set(rows.map((r) => r.id)), kinds: new Set(rows.map((r) => r.kind)) };
    const changes = rawChanges.map((c) => validChange(c, palette, known));
    const note = request.note === undefined ? "" : (text(request.note) ?? "");
    if (!changes.length) throw new Refused(400, "a proposal needs at least one change");
    const read = readProposals(file);
    if ("error" in read) throw new Refused(500, read.error);
    const created: Proposal = {
      id: nextId(new Set(records<{ id: string }>(read.proposals, ["id"]).map((p) => p.id))),
      at: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00"),
      status: "proposed",
      note,
      changes,
    };
    writeJsonAtomically(file, { ...read.document, proposals: [...read.proposals, created] });
    return created;
  });
  proposal.notified = await notifyAll(palette.notify, proposalMessage(proposal, file));
  await serialised(async () => {
    const latest = readProposals(file);
    if ("error" in latest) return;
    const proposals = latest.proposals.map((p) =>
      p && typeof p === "object" && (p as { id?: unknown }).id === proposal.id
        ? { ...p, notified: proposal.notified }
        : p,
    );
    writeJsonAtomically(file, { ...latest.document, proposals });
  }).catch((error) => console.error(error));
  return proposal;
}
