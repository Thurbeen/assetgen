import type { PlannedAsset } from "./regenerate-plan.ts";
import { esc } from "./labels.ts";
import { valueText } from "./asset-steps.ts";

type Recorded = { asset: string; value: unknown };
type Field = { step: string; label: string; key: string; recorded: Recorded[] };
export type Edits = Record<string, string>;
export type StepSettings = Record<string, Record<string, unknown>>;

const LONG_TEXT = 60;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const canBeReachedInside = (value: unknown): value is object => {
  const isAListOfObjects = Array.isArray(value) && value.length > 0 && value.every(isObject);
  return (
    (isObject(value) || isAListOfObjects) &&
    Object.keys(value).length > 0 &&
    Object.keys(value).every((key) => !key.includes("."))
  );
};

const leavesOf = (settings: object, within = ""): [string, unknown][] =>
  Object.entries(settings).flatMap(([key, value]) =>
    canBeReachedInside(value) ? leavesOf(value, `${within}${key}.`) : [[`${within}${key}`, value]],
  );

export function fieldsOf(assets: PlannedAsset[]): Field[] {
  const [first, ...others] = assets.map(({ asset, steps }) => ({
    asset,
    steps: new Map(
      steps.flatMap(({ step, label, does, settings }) =>
        does === "runs" ? [[step, { label, leaves: new Map(leavesOf(settings)) }] as const] : [],
      ),
    ),
  }));
  return [...(first?.steps ?? [])].flatMap(([step, { label, leaves }]) =>
    [...leaves].flatMap(([key, value]) => {
      const elsewhere = others.map(({ asset, steps }) => ({ asset, leaves: steps.get(step)?.leaves }));
      if (elsewhere.some((other) => !other.leaves?.has(key))) return [];
      const recorded = [
        { asset: first?.asset ?? "", value },
        ...elsewhere.map((other) => ({ asset: other.asset, value: other.leaves?.get(key) })),
      ];
      return [{ step, label, key, recorded }];
    }),
  );
}

const textOf = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const isTheSame = ({ recorded }: Field) => new Set(recorded.map(({ value }) => JSON.stringify(value))).size === 1;
const recordedText = (field: Field) => (isTheSame(field) ? textOf(field.recorded[0]?.value) : "");
const nameOf = ({ step, key }: Field) => `${step}.${key}`;

function control(field: Field, edits: Edits): string {
  const recorded = recordedText(field);
  const now = edits[nameOf(field)] ?? recorded;
  const differs = isTheSame(field)
    ? ""
    : ` placeholder="${esc(field.recorded.map(({ asset, value }) => `${asset}: ${valueText(value)}`).join(", "))}"`;
  const names = `data-setting="${esc(nameOf(field))}"${differs}`;
  const isLong = field.recorded.some(({ value }) => textOf(value).length > LONG_TEXT || textOf(value).includes("\n"));
  return isLong
    ? `<textarea rows="3" ${names}>\n${esc(now)}</textarea>`
    : `<input type="text" autocomplete="off" ${names} value="${esc(now)}">`;
}

export function settingFields(fields: Field[], edits: Edits): string {
  if (!fields.length) return `<p class="note">No recorded setting can be changed here.</p>`;
  return [...new Set(fields.map(({ step }) => step))]
    .map((step) => fields.filter((field) => field.step === step))
    .map(
      (ofStep) =>
        `<fieldset><legend>${esc(ofStep[0]?.label)}</legend>${ofStep.map((field) => `<label><span class="mono">${esc(field.key)}</span>${control(field, edits)}</label>`).join("")}</fieldset>`,
    )
    .join("");
}

function typedAs(recorded: unknown, text: string): { value: unknown } | { wrong: string } {
  if (typeof recorded === "string") return { value: text };
  if (typeof recorded === "number") {
    const value = Number(text);
    return text.trim() && Number.isFinite(value) ? { value } : { wrong: "must be a number" };
  }
  if (typeof recorded === "boolean")
    return ["true", "false"].includes(text.trim())
      ? { value: text.trim() === "true" }
      : { wrong: "must be true or false" };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { wrong: "must be JSON" };
  }
}

export function changedSettings(fields: Field[], edits: Edits): { settings: StepSettings; problem?: string } {
  const settings: StepSettings = {};
  for (const field of fields) {
    const text = edits[nameOf(field)];
    if (text === undefined || text === recordedText(field)) continue;
    const typed = typedAs(field.recorded[0]?.value, text);
    if ("wrong" in typed) return { settings: {}, problem: `${field.key} of ${field.label} ${typed.wrong}.` };
    settings[field.step] = { ...settings[field.step], [field.key]: typed.value };
  }
  return { settings };
}
