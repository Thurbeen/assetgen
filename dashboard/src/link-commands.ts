import { existsSync } from "node:fs";
import { NAME } from "../../core/src/compat.ts";
import { ROUTES } from "./api.ts";
import type { Command } from "./cli.ts";
import { jsonFile } from "./input.ts";
import { Refused } from "./review.ts";

function linksIn(file: string): unknown {
  if (!existsSync(file))
    throw new Refused(400, `${file} is no file: name the ideas of an asset with --use ID, or give a JSON file`);
  return jsonFile(file);
}

export const LINK_COMMANDS: Record<string, Command> = {
  "asset link": {
    usage: "asset link ASSET|FILE [ID...]",
    help: `record which ideas an asset that exists comes from, and draw nothing: ASSET --use ID (repeats), or a JSON file [{"asset":"NAME","entries":["ID"]}], of which nothing is written when one row is refused. It replaces the asset's earlier links. A link is not a use, so a draft idea may be linked. Take one away with ${NAME} asset unlink`,
    route: "POST /api/asset/link",
    run: ({ args: [target = "", ...ids], values, scope }) => {
      const entries = [...(values.use ?? []), ...ids];
      const links = entries.length ? [{ asset: target, entries }] : linksIn(target);
      return ROUTES["POST /api/asset/link"](scope(), { links });
    },
    line: ({ linked }: { linked: { asset: string; entries: string[] }[] }) =>
      linked.map(({ asset, entries }) => `${asset} comes from ${entries.join(", ")}`).join("\n"),
  },
  "asset unlink": {
    usage: "asset unlink ASSET [ID...]",
    help: "take ideas away from an asset's links, or all of them with no ID; the ideas its images were drawn from stay in their record",
    route: "POST /api/asset/unlink",
    run: ({ args: [asset, ...ids], values, scope }) =>
      ROUTES["POST /api/asset/unlink"](scope(), { asset, entries: [...(values.use ?? []), ...ids] }),
    line: ({ asset, entries }: { asset: string; entries: string[] }) =>
      entries.length
        ? `${asset} is still linked to ${entries.join(", ")}`
        : `${asset} has no linked idea; what its images were drawn from stays in their record`,
  },
};
