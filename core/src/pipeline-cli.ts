import { readFileSync } from "node:fs";
import { ContractError, parse } from "./contract.ts";
import { checkPipeline, Pipeline, type PipelineProblem, type PipelineSource } from "./pipeline.ts";

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const SOURCE_TEXT: Record<PipelineSource, string> = {
  store: "saved in the store",
  project: "the project config's pipeline",
  workflow: "made from the project config's workflow",
  default: "the default",
};

const problemLine = (problem: PipelineProblem) =>
  `  ${problem.level}: ${problem.stage ? `${problem.stage}: ` : ""}${problem.text}`;

export function pipelineLines(
  pipeline: Pipeline,
  source: PipelineSource,
  version: number,
  problems: PipelineProblem[],
): string[] {
  return [
    `pipeline${version ? ` version ${version}` : ""}: ${SOURCE_TEXT[source]}`,
    ...pipeline.stages.map(
      (stage, index) =>
        `${String(index + 1).padStart(2)}. ${stage.label} (${stage.id}, ${stage.kind}${stage.place ? `, ${stage.place}` : ""}${stage.board === false ? ", hidden" : ""}): ${stage.steps.join(", ")}`,
    ),
    ...problems.map(problemLine),
  ];
}

export function checkPipelineFile(file: string | undefined, json: boolean): number {
  if (!file) {
    console.error("assetsmith: pipeline check needs a FILE");
    return EXIT_USAGE;
  }
  let pipeline: Pipeline;
  try {
    pipeline = parse(Pipeline, JSON.parse(readFileSync(file, "utf8")), file);
  } catch (error) {
    if (!(error instanceof ContractError) && !(error instanceof SyntaxError) && !("code" in (error as object)))
      throw error;
    console.error(`assetsmith: ${(error as Error).message}`);
    return EXIT_FAILED;
  }
  const problems = checkPipeline(pipeline);
  console.log(json ? JSON.stringify({ problems }, null, 1) : problems.map(problemLine).join("\n") || "no problem");
  return problems.some((problem) => problem.level === "error") ? EXIT_FAILED : 0;
}
