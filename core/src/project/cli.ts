import { conceptPrompt, readProject, redrawPrompt, sidesOf, viewChecklist, viewPrompt } from "./index.ts";

const USAGE = `usage: node core/src/cli.ts project check FILE
       node core/src/cli.ts project rules FILE ASSET KIND
       node core/src/cli.ts project prompts FILE ASSET KIND PROMPT

  check   validate a project config against core/schemas/project.schema.json
  rules   print the view and pose rules of one asset as JSON, for a reviewer
  prompts print the concept, redraw and view prompts of one asset as JSON, for the generator

exit: 0 valid, 1 the config breaks the schema or names no such kind, 2 wrong usage`;

export function runProject(args: string[]): number {
  const [command, file, asset, kind, prompt] = args;
  const wanted = { check: 2, rules: 4, prompts: 5 }[command ?? ""] ?? -1;
  if (args.length !== wanted || !file) {
    console.error(USAGE);
    return 2;
  }
  try {
    const project = readProject(file);
    if (command === "check") {
      console.log(`ok: ${project.name}, ${Object.keys(project.kinds).length} kinds`);
      return 0;
    }
    const subject = { id: asset as string, kind: kind as string, prompt: prompt as string };
    const printed =
      command === "rules"
        ? viewChecklist(project, subject)
        : {
            concept: conceptPrompt(project, subject),
            redraw: redrawPrompt(project, subject),
            views: Object.fromEntries(
              sidesOf(project, subject).map((side) => [side, viewPrompt(project, subject, side)]),
            ),
          };
    console.log(JSON.stringify(printed, null, 1));
    return 0;
  } catch (error) {
    console.error(`assetgen: ${(error as Error).message}`);
    return 1;
  }
}
