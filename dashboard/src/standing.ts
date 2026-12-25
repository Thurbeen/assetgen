import type { PlacedIn } from "../../core/src/standing.ts";
import type { steps } from "./steps.ts";

export * from "../../core/src/standing.ts";

export type Placed = PlacedIn<ReturnType<typeof steps>>;
