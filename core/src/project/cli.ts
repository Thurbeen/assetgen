import { readProject, viewChecklist } from "./index.ts";

const USAGE = `usage: node core/src/cli.ts project check FILE
       node core/src/cli.ts project rules FILE ASSET KIND

  check   validate a project config against core/schemas/project.schema.json
  rules   print the view and pose rules of one asset as JSON, for the review agent

exit: 0 valid, 1 the config breaks the schema or names no such kind, 2 wrong usage`;

export function runProject(args: string[]): number {
  const [command, file, asset, kind] = args;
  const wanted = command === "check" ? 2 : command === "rules" ? 4 : -1;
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
    console.log(JSON.stringify(viewChecklist(project, { id: asset as string, kind: kind as string }), null, 1));
    return 0;
  } catch (error) {
    console.error(`assetgen: ${(error as Error).message}`);
    return 1;
  }
}
