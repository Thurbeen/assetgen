import { readFileSync } from "node:fs";
import Type from "typebox";
import { parse } from "../contract.ts";
import { SubjectPose } from "../schema/references.ts";
import {
  conceptPrompt,
  projectProblems,
  readProject,
  redrawPrompt,
  rigPosePrompt,
  rigPoseViews,
  sidesOf,
  viewChecklist,
  viewPrompt,
} from "./index.ts";

const USAGE = `usage: node core/src/cli.ts project check FILE [ASSETS]
       node core/src/cli.ts project rules FILE ASSET KIND [--pose POSE]
       node core/src/cli.ts project prompts FILE ASSET KIND PROMPT [--pose POSE]

  check   validate a project config against core/schemas/project.schema.json and its own rules,
          and, given an ASSETS JSON list of {id, kind}, that every asset's kind is declared
  rules   print the view and pose rules of one asset as JSON, for a reviewer
  prompts print the concept, redraw, view and rig-pose prompts of one asset as JSON, for the generator
  --pose  two-legs, four-legs or as-drawn: how an asset with a subject was drawn; see its brief

exit: 0 valid, 1 the config or the asset list breaks the schema or the project rules, or names no such kind,
      2 wrong usage`;

const AssetList = Type.Array(Type.Object({ id: Type.String(), kind: Type.String() }));

function assetList(path: string): { id: string; kind: string }[] {
  let listed: unknown;
  try {
    listed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`);
  }
  return parse(AssetList, listed, path);
}

function posedArgs(args: string[]): { positionals: string[]; pose?: string } {
  const at = args.indexOf("--pose");
  return at < 0 ? { positionals: args } : { positionals: args.toSpliced(at, 2), pose: args[at + 1] ?? "" };
}

export function runProject(args: string[]): number {
  const { positionals, pose } = posedArgs(args);
  const [command, file, asset, kind, prompt] = positionals;
  const wanted = { check: [2, 3], rules: [4], prompts: [5] }[command ?? ""] ?? [];
  if (!wanted.includes(positionals.length) || !file || (command === "check" && pose !== undefined)) {
    console.error(USAGE);
    return 2;
  }
  try {
    const project = readProject(file);
    if (command === "check") {
      const problems = projectProblems(project, asset ? assetList(asset) : []);
      if (problems.length > 0) {
        console.error(`thurcast: ${file}: ${problems.join("; ")}`);
        return 1;
      }
      console.log(`ok: ${project.name}, ${Object.keys(project.kinds).length} kinds`);
      return 0;
    }
    const subject = {
      id: asset as string,
      kind: kind as string,
      prompt: prompt as string,
      ...(pose === undefined ? {} : { pose: parse(SubjectPose, pose, "--pose") }),
    };
    const printed =
      command === "rules"
        ? viewChecklist(project, subject)
        : {
            concept: conceptPrompt(project, subject),
            redraw: redrawPrompt(project, subject),
            views: Object.fromEntries(
              sidesOf(project, subject).map((side) => [side, viewPrompt(project, subject, side)]),
            ),
            rig_pose: Object.fromEntries(
              rigPoseViews(project, subject).map((view) => [view, rigPosePrompt(project, subject, view)]),
            ),
          };
    console.log(JSON.stringify(printed, null, 1));
    return 0;
  } catch (error) {
    console.error(`thurcast: ${(error as Error).message}`);
    return 1;
  }
}
