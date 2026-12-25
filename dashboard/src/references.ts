import { existsSync, readFileSync } from "node:fs";
import { fileIn } from "../../core/src/bulk.ts";
import { ContractError, parse } from "../../core/src/contract.ts";
import { GENERIC_PROJECT, type ProjectConfig, usualPose } from "../../core/src/project/index.ts";
import {
  createAsset,
  hasAssets,
  leadingEntries,
  missingForStyle,
  originOf,
  usesByEntry,
} from "../../core/src/references/create.ts";
import {
  decideDirection,
  inForce,
  pinsChangedSince,
  proposeDirection,
  readDirections,
  waiting,
} from "../../core/src/references/direction.ts";
import {
  createProposed,
  editProposal,
  type Shown,
  proposeAssets,
  proposeFromIdeas,
} from "../../core/src/references/proposals.ts";
import { fullIdeaId, shortIdeaIds } from "../../core/src/references/idea-ids.ts";
import { linkAssets, unlinkAsset } from "../../core/src/references/links.ts";
import { isOnlyALink, readProposals } from "../../core/src/references/proposals-file.ts";
import { draftDirection } from "../../core/src/references/draft.ts";
import { MAX_FRAMES, MAX_PIXELS, MAX_REFERENCE_BYTES, MAX_SIDE } from "../../core/src/references/images.ts";
import {
  type Added,
  addReference,
  editReference,
  groupsOf,
  MAX_PINNED,
  MAX_REFERENCES,
  readLibrary,
  removeReference,
  renameGroup,
} from "../../core/src/references/library.ts";
import { assertRunnerStore, Refusal } from "../../core/src/runner/queue.ts";
import {
  AssetLink,
  LIMITS,
  NewAsset,
  ProposalEdit,
  ProposedRow,
  type Reference,
  REFERENCE_TYPES,
  ReferenceEdit,
} from "../../core/src/schema/references.ts";
import { MAX_STYLE_IMAGES } from "../../core/src/workers/klein/style.ts";
import { decidedBy } from "../../core/src/decided-by.ts";
import { type Config, controlOf, letsSomeoneIn } from "./config.ts";
import { newestPicture, Refused } from "./review.ts";

type Asked = { config: Config; agentTask?: string; statedByThePerson?: boolean };

const PERSON = "owner";
const STATUS_OF: Record<string, number> = {
  "not-found": 404,
  "person-only": 403,
  "too-large": 413,
  "not-an-image": 415,
};
const CONFLICT = 409;
const INPUTS = ["the entry", "the asset", "the direction", "the proposed asset", "the link"];

const actsForThePerson = ({ agentTask, statedByThePerson }: Asked) =>
  agentTask === undefined || statedByThePerson === true;
const by = ({ agentTask, statedByThePerson }: Asked) =>
  statedByThePerson ? decidedBy(agentTask) : (agentTask ?? PERSON);
const limitsOf = (asked: Asked) => ({ draftsOnly: !actsForThePerson(asked) });
const styleProject = (config: Config) => config.project ?? GENERIC_PROJECT;

async function refusing<Result>(work: () => Result | Promise<Result>): Promise<Result> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ContractError)
      throw INPUTS.includes(error.source)
        ? new Refused(400, error.message, { code: "invalid" })
        : new Refused(CONFLICT, error.message, { code: "unreadable" });
    if (error instanceof Refusal)
      throw new Refused(STATUS_OF[String(error.details.code)] ?? CONFLICT, error.message, error.details);
    throw error;
  }
}

function fieldsOf(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Refused(400, "send a JSON object");
  return body as Record<string, unknown>;
}

function textIn(fields: Record<string, unknown>, name: string): string {
  const value = fields[name];
  if (typeof value !== "string" || !value) throw new Refused(400, `${name} must be text`);
  return value;
}

const editIn = (fields: Record<string, unknown>) => parse(ReferenceEdit, fields, "the entry");

const withUrls = (config: Config, entry: Reference) => {
  const url = (name: string) => `/p/${config.id}/reference/${entry.id}/${name}`;
  return {
    ...entry,
    ...(entry.picture
      ? {
          url: url("original"),
          still_urls: entry.picture.stills.map(({ file }) => url(file.slice(entry.id.length + 1))),
        }
      : {}),
  };
};

const answeredEntry = (config: Config, entry: Reference) => ({
  ...withUrls(config, entry),
  short: shortIdeaIds(readLibrary(config.store)).get(entry.id) ?? entry.id,
});

const answered = async (config: Config, added: Promise<Added>) => {
  const { duplicate, ...entry } = await added;
  return { ...answeredEntry(config, entry), duplicate: duplicate === true };
};

type NamesIdeas = { entries?: string[]; subject?: string };

function withFullIds<Named extends NamesIdeas>({ store }: Config, named: Named): Named {
  const library = readLibrary(store);
  const { entries, subject } = named;
  return {
    ...named,
    ...(entries === undefined ? {} : { entries: [...new Set(entries.map((id) => fullIdeaId(library, id)))] }),
    ...(subject === undefined ? {} : { subject: fullIdeaId(library, subject) }),
  };
}

const ideaIdIn = ({ store }: Config, fields: Record<string, unknown>) =>
  fullIdeaId(readLibrary(store), textIn(fields, "id"));

function cannotCreateIn(store: string): string | null {
  try {
    assertRunnerStore(store);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export const origin = ({ config }: Asked, id: string) => refusing(() => ({ origin: originOf(config.store, id) }));

const usualPosesOf = (project: ProjectConfig, id = "") =>
  Object.fromEntries(
    Object.keys(project.kinds).flatMap((kind) => {
      const usual = usualPose(project, { id, kind });
      return usual ? [[kind, usual]] : [];
    }),
  );

const ownPosesOf = (project: ProjectConfig) =>
  Object.fromEntries(
    Object.entries(project.assets ?? {})
      .filter(([, { body }]) => body)
      .map(([id]) => [id, usualPosesOf(project, id)]),
  );

export function library({ config }: Asked) {
  return refusing(() => {
    if (!existsSync(config.store)) throw new Refusal("this project's store folder cannot be found");
    const entries = readLibrary(config.store);
    const versions = readDirections(config.store);
    const uses = usesByEntry(config.store);
    const shortIds = shortIdeaIds(entries);
    return {
      entries: entries.map((entry) => ({
        ...withUrls(config, entry),
        short: shortIds.get(entry.id) ?? entry.id,
        used_by: {
          directions: versions
            .filter(({ references }) => references.some(({ id }) => id === entry.id))
            .map(({ version }) => version),
          assets: (uses.get(entry.id) ?? []).map(({ asset }) => asset),
          links: (uses.get(entry.id) ?? []).flatMap(({ asset, linked_by: by }) =>
            by === undefined ? [] : { asset, by },
          ),
        },
      })),
      groups: groupsOf(entries),
      leading: leadingEntries(config.store),
      missing: missingForStyle(config.store),
      writable: letsSomeoneIn(controlOf(config)),
      kinds: Object.keys(styleProject(config).kinds),
      poses: usualPosesOf(styleProject(config)),
      own_poses: ownPosesOf(styleProject(config)),
      cannot_create: cannotCreateIn(config.store),
      has_assets: hasAssets(config.store),
      limits: {
        bytes: MAX_REFERENCE_BYTES,
        frames: MAX_FRAMES,
        side: MAX_SIDE,
        pixels: MAX_PIXELS,
        entries: MAX_REFERENCES,
        pinned: MAX_PINNED,
        style_images: MAX_STYLE_IMAGES,
        types: REFERENCE_TYPES,
        text: LIMITS,
      },
    };
  });
}

export function addEntry(asked: Asked, body: unknown) {
  const { asset, ...fields } = fieldsOf(body);
  return refusing(() => {
    const edit = editIn(fields);
    const added = { ...edit, ...limitsOf(asked), by: by(asked) };
    if (asset === undefined) return answered(asked.config, addReference(asked.config.store, added));
    const name = textIn({ asset }, "asset");
    const picture = newestPicture(asked.config, name);
    if (!picture) throw new Refused(404, `the asset ${name} has no picture yet`, { code: "not-found" });
    const bytes = readFileSync(fileIn(asked.config.store, picture));
    return answered(asked.config, addReference(asked.config.store, { title: name, ...added, bytes, asset: name }));
  });
}

export function uploadEntry(asked: Asked, body: unknown) {
  const { bytes, ...fields } = fieldsOf(body);
  if (!(bytes instanceof Uint8Array)) throw new Refused(400, "send the bytes of one file");
  return refusing(() =>
    answered(
      asked.config,
      addReference(asked.config.store, { ...editIn(fields), ...limitsOf(asked), bytes, by: by(asked) }),
    ),
  );
}

export function editEntry(asked: Asked, body: unknown) {
  const { id, ...fields } = fieldsOf(body);
  return refusing(async () =>
    answeredEntry(
      asked.config,
      await editReference(asked.config.store, ideaIdIn(asked.config, { id }), editIn(fields), limitsOf(asked)),
    ),
  );
}

export const removeEntry = (asked: Asked, body: unknown) =>
  refusing(() => removeReference(asked.config.store, ideaIdIn(asked.config, fieldsOf(body)), limitsOf(asked)));

export function renameEntries(asked: Asked, body: unknown) {
  const { from, to } = fieldsOf(body);
  if (typeof to !== "string" || to.trim().length > LIMITS.group)
    throw new Refused(400, `to must be text of at most ${LIMITS.group} characters; empty dissolves the group`);
  return refusing(() => renameGroup(asked.config.store, textIn({ from }, "from"), to, limitsOf(asked)));
}

export function direction({ config }: Asked) {
  return refusing(() => {
    const versions = readDirections(config.store);
    const proposed = waiting(versions);
    const shown = proposed ?? inForce(versions);
    return {
      in_force: inForce(versions) ?? null,
      waiting: proposed ?? null,
      pins_changed: shown ? pinsChangedSince(shown, readLibrary(config.store)) : false,
      versions,
      project_style: styleProject(config).style.concept,
    };
  });
}

export const directionDraft = ({ config }: Asked) => refusing(() => draftDirection(config.store, styleProject(config)));

export const propose = (asked: Asked, body: unknown) =>
  refusing(() => proposeDirection(asked.config.store, body, by(asked)));

export function decide(asked: Asked, body: unknown) {
  const { version, decision } = fieldsOf(body);
  if (!actsForThePerson(asked))
    throw new Refused(403, "only a person confirms or dismisses a direction", { code: "person-only" });
  if (typeof version !== "number") throw new Refused(400, "version must be a number");
  if (decision !== "confirmed" && decision !== "dismissed")
    throw new Refused(400, "decision must be confirmed or dismissed");
  return refusing(() => decideDirection(asked.config.store, version, decision, by(asked)));
}

export const newAsset = ({ config }: Asked, body: unknown) =>
  refusing(() =>
    createAsset(config.store, styleProject(config), withFullIds(config, parse(NewAsset, body, "the asset"))),
  );

export const proposals = ({ config }: Asked) =>
  refusing(() => ({ proposals: readProposals(config.store).filter((row) => !isOnlyALink(row)) }));

export function linkToIdeas(asked: Asked, body: unknown) {
  const { links } = fieldsOf(body);
  if (!Array.isArray(links) || !links.length)
    throw new Refused(400, 'links must be a list: [{"asset": "NAME", "entries": ["ID"]}]');
  return refusing(() =>
    linkAssets(
      asked.config.store,
      links.map((link) => withFullIds(asked.config, parse(AssetLink, link, "the link"))),
      by(asked),
    ),
  );
}

export function unlinkFromIdeas({ config }: Asked, body: unknown) {
  const { asset, entries = [] } = fieldsOf(body);
  if (!Array.isArray(entries) || !entries.every((id) => typeof id === "string"))
    throw new Refused(400, "entries must list the ids of ideas; empty for all of them");
  return refusing(() =>
    unlinkAsset(config.store, textIn({ asset }, "asset"), withFullIds(config, { entries }).entries),
  );
}

export function proposeList(asked: Asked, body: unknown) {
  const { rows } = fieldsOf(body);
  const { store } = asked.config;
  const project = styleProject(asked.config);
  if (rows === undefined) return refusing(() => proposeFromIdeas(store, project, by(asked)));
  if (!Array.isArray(rows) || !rows.length) throw new Refused(400, "rows must be a list of proposed assets");
  return refusing(() =>
    proposeAssets(
      store,
      project,
      rows.map((row) => withFullIds(asked.config, parse(ProposedRow, row, "the proposed asset"))),
      by(asked),
    ),
  );
}

export function editProposed(asked: Asked, body: unknown) {
  const { id, ...fields } = fieldsOf(body);
  if (asked.agentTask && fields.state !== undefined)
    throw new Refused(403, "only a person dismisses a proposed asset or takes it back", { code: "person-only" });
  return refusing(() =>
    editProposal(
      asked.config.store,
      styleProject(asked.config),
      textIn({ id }, "id"),
      withFullIds(asked.config, parse(ProposalEdit, fields, "the proposed asset")),
    ),
  );
}

function shownIn(config: Config, row: unknown): Shown {
  const { id, ...rest } = fieldsOf(row);
  return { id: textIn({ id }, "id"), ...withFullIds(config, parse(ProposedRow, rest, "the proposed asset")) };
}

export async function createFromList(asked: Asked, body: unknown) {
  const { rows } = fieldsOf(body);
  if (!actsForThePerson(asked))
    throw new Refused(403, "only a person creates assets from the list", { code: "person-only" });
  if (!Array.isArray(rows) || !rows.length)
    throw new Refused(400, "rows must list each asset to create as it was shown");
  const shown = await refusing(() => rows.map((row) => shownIn(asked.config, row)));
  const created = [];
  const refused = [];
  for (const row of shown)
    try {
      const { proposal, batch } = await createProposed(asked.config.store, styleProject(asked.config), row);
      created.push({ ...proposal, batch });
    } catch (error) {
      refused.push({ id: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  return { created, refused };
}
