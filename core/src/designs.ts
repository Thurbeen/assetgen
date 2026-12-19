export const PREVIEW_STAGE = "preview";

export const WAITS_FOR_A_RENTAL = "batch A waits for a rental";

export const DESIGN_OUTPUT = /(?:^|\/)design-(\d+)\.png$/;

export const designFile = (design: number) => `design-${design}.png`;

export const designsIn = (paths: string[]): number => paths.filter((path) => DESIGN_OUTPUT.test(path)).length;
