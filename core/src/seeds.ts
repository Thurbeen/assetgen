export const GATE_2_STAGE = "cutout";

const SEED_OUTPUT = /(?:^|\/)(seed-\d+)[.-][^/]*$/;

export const seedOf = (path: string): string | undefined => SEED_OUTPUT.exec(path)?.[1];

export const seedsOf = (paths: string[]): Set<string> => new Set(paths.flatMap((path) => seedOf(path) ?? []));

export const SHAPE_STAGE = "shape";
export const WINNER_STAGE = "winner";
export const TEXTURE_STAGE = "texture";

export const TRY_INPUT = /^shape\/try-(\d+)\.glb$/;
