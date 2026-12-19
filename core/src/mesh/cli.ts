import { parseArgs } from "node:util";
import { ImageError } from "./image.ts";
import { checkLods, LOD_RULES, LodError } from "./lod.ts";
import { checkMesh, MESH_RULES } from "./mesh.ts";
import { ModelError } from "./model.ts";
import { PaletteError, readPalette } from "./palette.ts";
import { checkSilhouette, SILHOUETTE_RULES } from "./silhouette.ts";
import { checkTextures, TEXTURE_RULES } from "./texture.ts";
import { checkUvs, type TextureSize, UV_RULES } from "./uv.ts";
import { CheckError, type CheckResult } from "./verdict.ts";

const USAGE = `usage: node core/src/cli.ts check mesh MODEL [--symmetry-plane-x X] [--weld-tolerance D]
       node core/src/cli.ts check uv MODEL --texture-size N|WxH --padding PIXELS
       node core/src/cli.ts check texture MAP.png|MODEL... [--palette FILE]
       node core/src/cli.ts check silhouette RENDER.png CONCEPT.png [--palette FILE] [--alpha-cutoff 0-255]
       node core/src/cli.ts check lod LOD0 LOD1... [--budgets N,N,...]

  Measures a glTF or glb model, or PNG images, and judges the numbers against
  the thresholds passed in. With no threshold it only measures.
  Exit code 0: every threshold holds; 1: one does not; 2: wrong usage or an
  unreadable file; 3: the check itself failed.

  --threshold NAME=VALUE   judge one measure; repeat for several
  --json                   print the metrics and verdicts as JSON
  --palette FILE           a JSON list of #rrggbb colours

thresholds:
  mesh        ${Object.keys(MESH_RULES).join(" ")}
  uv          ${Object.keys(UV_RULES).join(" ")}
  texture     ${Object.keys(TEXTURE_RULES).join(" ")}
  silhouette  ${Object.keys(SILHOUETTE_RULES).join(" ")}
  lod         ${Object.keys(LOD_RULES).join(" ")}

example: node core/src/cli.ts check mesh hero.glb --threshold maxBoundaryEdges=0 --threshold maxTriangles=5000 --json`;

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_BROKEN = 3;

class UsageError extends Error {}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        threshold: { type: "string", multiple: true },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        "texture-size": { type: "string" },
        padding: { type: "string" },
        palette: { type: "string" },
        "alpha-cutoff": { type: "string" },
        budgets: { type: "string" },
        "symmetry-plane-x": { type: "string" },
        "weld-tolerance": { type: "string" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

type Values = ReturnType<typeof parse>["values"];

const DECIMAL_NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

function number(text: string, what: string): number {
  const value = Number(text);
  if (!DECIMAL_NUMBER.test(text) || !Number.isFinite(value)) throw new UsageError(`${what} is not a number`);
  return value;
}

function thresholdsFor<Name extends string>(
  given: string[] = [],
  rules: Record<Name, unknown>,
): Partial<Record<Name, number>> {
  const thresholds: Partial<Record<Name, number>> = {};
  for (const entry of given) {
    const cut = entry.indexOf("=");
    const name = cut < 0 ? entry : entry.slice(0, cut);
    if (!Object.hasOwn(rules, name))
      throw new UsageError(`unknown threshold ${name}; this check knows: ${Object.keys(rules).join(", ")}`);
    if (cut < 0) throw new UsageError(`--threshold ${entry} has no value: write ${name}=VALUE`);
    if (Object.hasOwn(thresholds, name)) throw new UsageError(`--threshold ${name} is given twice`);
    thresholds[name as Name] = number(entry.slice(cut + 1), `--threshold ${entry}`);
  }
  return thresholds;
}

function textureSize(text: string | undefined): TextureSize {
  if (text === undefined)
    throw new UsageError("check uv needs --texture-size N or WxH, the size of the texture in pixels");
  const [width = 0, height = width, ...more] = text.split("x").map((side) => number(side, `--texture-size ${text}`));
  if (more.length > 0) throw new UsageError(`--texture-size ${text} is not N or WxH`);
  return { width, height };
}

function optional(text: string | undefined, flag: string): number | undefined {
  return text === undefined ? undefined : number(text, `${flag} ${text}`);
}

function files(positionals: string[], check: string, atLeast: number, atMost = Infinity): string[] {
  if (positionals.length < atLeast || positionals.length > atMost) {
    const wanted =
      atMost === atLeast ? `${atLeast}` : atMost === Infinity ? `at least ${atLeast}` : `${atLeast} to ${atMost}`;
    throw new UsageError(
      `check ${check} takes ${wanted} file${atLeast === 1 && atMost === 1 ? "" : "s"}, got ${positionals.length}`,
    );
  }
  return positionals;
}

const OPTIONS_OF_CHECK = {
  mesh: ["symmetry-plane-x", "weld-tolerance"],
  uv: ["texture-size", "padding"],
  texture: ["palette"],
  silhouette: ["palette", "alpha-cutoff"],
  lod: ["budgets"],
} satisfies Record<string, string[]>;

type CheckName = keyof typeof OPTIONS_OF_CHECK;

function isCheckName(name: string | undefined): name is CheckName {
  return name !== undefined && Object.hasOwn(OPTIONS_OF_CHECK, name);
}

const OPTIONS_OF_EVERY_CHECK = ["threshold", "json", "help"];

function refuseOptionsOfOtherChecks(check: CheckName, values: Values): void {
  const allowed: string[] = [...OPTIONS_OF_EVERY_CHECK, ...OPTIONS_OF_CHECK[check]];
  const foreign = Object.entries(values).find(([name, value]) => value !== undefined && !allowed.includes(name));
  if (foreign) throw new UsageError(`--${foreign[0]} is not an option of check ${check}`);
}

async function run(check: string | undefined, positionals: string[], values: Values): Promise<CheckResult<object>> {
  if (!isCheckName(check))
    throw new UsageError(
      `unknown check: ${check ?? "(none)"}; the checks are ${Object.keys(OPTIONS_OF_CHECK).join(", ")}`,
    );
  refuseOptionsOfOtherChecks(check, values);
  const palette = values.palette === undefined ? undefined : readPalette(values.palette);
  switch (check) {
    case "mesh": {
      const symmetryPlaneX = optional(values["symmetry-plane-x"], "--symmetry-plane-x");
      const weldTolerance = optional(values["weld-tolerance"], "--weld-tolerance");
      const [file = ""] = files(positionals, check, 1, 1);
      return checkMesh(file, thresholdsFor(values.threshold, MESH_RULES), {
        ...(symmetryPlaneX === undefined ? {} : { symmetryPlaneX }),
        ...(weldTolerance === undefined ? {} : { weldTolerance }),
      });
    }
    case "uv": {
      const [file = ""] = files(positionals, check, 1, 1);
      const size = textureSize(values["texture-size"]);
      if (values.padding === undefined)
        throw new UsageError("check uv needs --padding PIXELS, the gap islands must keep between them");
      return checkUvs(file, thresholdsFor(values.threshold, UV_RULES), {
        textureSize: size,
        paddingPx: number(values.padding, `--padding ${values.padding}`),
      });
    }
    case "texture":
      return checkTextures(files(positionals, check, 1), thresholdsFor(values.threshold, TEXTURE_RULES), {
        palette: palette ?? null,
      });
    case "silhouette": {
      const [render = "", concept = ""] = files(positionals, check, 2, 2);
      const alphaCutoff = optional(values["alpha-cutoff"], "--alpha-cutoff");
      return checkSilhouette(render, concept, thresholdsFor(values.threshold, SILHOUETTE_RULES), {
        ...(palette ? { palette } : {}),
        ...(alphaCutoff === undefined ? {} : { alphaCutoff }),
      });
    }
    case "lod": {
      const budgets = values.budgets?.split(",").map((budget) => number(budget, `--budgets ${values.budgets}`));
      return checkLods(files(positionals, check, 1), {
        ...thresholdsFor(values.threshold, LOD_RULES),
        ...(budgets ? { budgets } : {}),
      });
    }
  }
}

export function reportLines(result: CheckResult<object>): string[] {
  const failed = result.verdicts.filter((verdict) => !verdict.passed).length;
  const total = result.verdicts.length;
  const summary =
    total === 0
      ? `ok: ${result.check}, no threshold given`
      : failed === 0
        ? `ok: ${result.check}, ${total} of ${total} thresholds met`
        : `FAILED: ${result.check}, ${failed} of ${total} thresholds not met`;
  return [
    ...Object.entries(result.metrics).map(
      ([name, value]) =>
        `${name}  ${typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)}`,
    ),
    ...result.verdicts.map((verdict) => `${verdict.passed ? "PASS" : "FAIL"}  ${verdict.message}`),
    summary,
  ];
}

const WRONG_INPUT = [UsageError, CheckError, ModelError, ImageError, PaletteError, LodError];

export async function runCheck(argv: string[]): Promise<number> {
  try {
    const { values, positionals } = parse(argv);
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    const [check, ...rest] = positionals;
    const result = await run(check, rest, values);
    console.log(values.json ? JSON.stringify(result, null, 1) : reportLines(result).join("\n"));
    return result.passed ? 0 : EXIT_FAILED;
  } catch (error) {
    if (WRONG_INPUT.some((kind) => error instanceof kind)) {
      console.error(`assetsmith check: ${(error as Error).message}\n\n${USAGE}`);
      return EXIT_USAGE;
    }
    console.error(
      `assetsmith check: the check itself failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    return EXIT_BROKEN;
  }
}
