import { esc } from "./labels.ts";

export type ResultType = "2d" | "3d";
export type TypeCounts = Record<ResultType, number>;

export const RESULT_TYPES: ResultType[] = ["2d", "3d"];
export const TYPE_LABEL: Record<ResultType, string> = { "2d": "2D", "3d": "3D" };

export const otherType = (type: ResultType): ResultType => (type === "2d" ? "3d" : "2d");

export const askedType = (params: URLSearchParams): ResultType | undefined =>
  RESULT_TYPES.find((type) => type === params.get("type"));

export const countTypes = (all: ResultType[]): TypeCounts => ({
  "2d": all.filter((type) => type === "2d").length,
  "3d": all.filter((type) => type === "3d").length,
});

export const typeTabs = (shown: ResultType, counts: Partial<TypeCounts>, href: (type: ResultType) => string) =>
  `<nav class="segmented asset-types" aria-label="2D or 3D">${RESULT_TYPES.map(
    (type) =>
      `<a data-nav data-type="${type}" href="${esc(href(type))}"${type === shown ? ` aria-current="true"` : ""}>${TYPE_LABEL[type]} <span class="count">${counts[type] ?? "…"}</span></a>`,
  ).join("")}</nav>`;

export const typeSwitch = (shown: ResultType | undefined, counts: TypeCounts) => {
  const button = (value: string, label: string, count: number, isShown: boolean) =>
    `<button type="button" data-filter="type" data-value="${value}" aria-pressed="${isShown}">${label} <span class="count">${count}</span></button>`;
  return `<div class="segmented rv-types" role="group" aria-label="2D or 3D">${button("", "All", counts["2d"] + counts["3d"], !shown)}${RESULT_TYPES.map((type) => button(type, TYPE_LABEL[type], counts[type], type === shown)).join("")}</div>`;
};
