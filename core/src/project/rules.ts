import { type Kind, type ProjectConfig, SIDES, type Side, type View } from "./schema.ts";

export type ProjectAsset = { id: string; kind: string; prompt: string };

export type ViewRule = { camera: string; facing: string; prompt: string };

export const VIEW_RULES: Record<View, ViewRule> = {
  front: {
    camera: "level with the middle of the subject, straight in front of it",
    facing: "the subject faces the viewer",
    prompt: "Show this subject from the front: the camera level with its middle, the subject facing the viewer.",
  },
  back: {
    camera: "level with the middle of the subject, straight behind it",
    facing: "the subject faces away from the viewer; only its back shows",
    prompt:
      "Show this exact subject from directly behind: a back view, the camera level with its middle, the subject facing away from the viewer.",
  },
  left: {
    camera: "level with the middle of the subject, at 90 degrees to its left side",
    facing: "the subject faces the left edge of the image; a true profile, never a three-quarter view",
    prompt:
      "Show this exact subject in a strict side profile of its left side: the camera level with its middle and at 90 degrees to its left, so that it faces the left edge of the image. A true profile, not a three-quarter view: only its left side shows.",
  },
  right: {
    camera: "level with the middle of the subject, at 90 degrees to its right side",
    facing: "the subject faces the right edge of the image; a true profile, never a three-quarter view",
    prompt:
      "Show this exact subject in a strict side profile of its right side: the camera level with its middle and at 90 degrees to its right, so that it faces the right edge of the image. A true profile, not a three-quarter view: only its right side shows.",
  },
  top: {
    camera: "directly above the subject, looking straight down",
    facing: "the top of the subject fills the view; never an angled or isometric view",
    prompt:
      "Show this exact subject from directly above: the camera looks straight down at it, a top-down view, not an angled view.",
  },
};

export const CONSISTENCY =
  "Same subject as the reference image: the same parts, props, hands and palette, in the same places and the same pose. Draw only what the reference shows, seen from this angle, and add nothing.";

const POSES = {
  A: "Neutral rig-ready A pose: standing straight, arms held down and out at about 45 degrees and clear of the body, legs apart, hands open with the fingers apart, nothing held across the body, not an action pose.",
  T: "Neutral rig-ready T pose: standing straight, arms straight out to the sides level with the shoulders and clear of the body, legs apart, hands open with the fingers apart, nothing held across the body, not an action pose.",
  creature:
    "Neutral rig-ready rest pose: standing still, every limb visible and apart from the body and from the other limbs, tail and wings clear of the body, not an action pose.",
} as const;

export function kindOf(project: ProjectConfig, kind: string): Kind {
  const found = Object.hasOwn(project.kinds, kind) ? project.kinds[kind] : undefined;
  if (!found)
    throw new Error(`the kind ${kind} is not in the project ${project.name}: ${Object.keys(project.kinds).join(", ")}`);
  return found;
}

const ownViews = (project: ProjectConfig, asset: string) =>
  project.assets && Object.hasOwn(project.assets, asset) ? project.assets[asset] : undefined;

export function sidesOf(project: ProjectConfig, asset: Pick<ProjectAsset, "id" | "kind">): Side[] {
  const wanted = ownViews(project, asset.id)?.views ?? kindOf(project, asset.kind).views;
  return SIDES.filter((side) => wanted.includes(side));
}

export const viewsOf = (project: ProjectConfig, asset: Pick<ProjectAsset, "id" | "kind">): View[] => [
  "front",
  ...sidesOf(project, asset),
];

export function poseRule(project: ProjectConfig, kind: string): string | undefined {
  const { animated, body } = kindOf(project, kind);
  if (!animated || body === "object") return undefined;
  return body === "humanoid" ? POSES[project.pose.humanoid] : POSES.creature;
}

const joined = (...parts: (string | undefined)[]) =>
  parts
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");

const sentence = (prompt: string) => (/[.!?]$/.test(prompt.trim()) ? prompt.trim() : `${prompt.trim()}.`);

export const conceptPrompt = (project: ProjectConfig, asset: ProjectAsset, style = project.style.concept): string =>
  joined(sentence(asset.prompt), VIEW_RULES.front.prompt, poseRule(project, asset.kind), project.framing, style);

export const redrawPrompt = (project: ProjectConfig, asset: ProjectAsset, editStyle = project.style.edit): string =>
  joined(editStyle, sentence(asset.prompt), VIEW_RULES.front.prompt, poseRule(project, asset.kind), project.framing);

const escaped = (phrase: string) => phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function withoutFrontPhrases(prompt: string, frontPhrases: readonly string[]): string {
  if (frontPhrases.length === 0) return prompt.trim();
  const asked = new RegExp(`(,\\s*)?\\b(${frontPhrases.map(escaped).join("|")})\\b(,)?`, "gi");
  return prompt
    .replace(asked, (_phrase, before: string | undefined, _said, after: string | undefined) =>
      before && after ? "," : "",
    )
    .replace(/\s+([.,])/g, "$1")
    .replaceAll("..", ".")
    .trim();
}

export const viewPrompt = (project: ProjectConfig, asset: ProjectAsset, side: Side): string =>
  joined(
    project.view_wording?.[side] ?? VIEW_RULES[side].prompt,
    poseRule(project, asset.kind),
    CONSISTENCY,
    project.consistency,
    project.framing,
    withoutFrontPhrases(asset.prompt, project.front_phrases),
  );

export type ViewChecklist = {
  asset: string;
  kind: string;
  views: ({ view: View } & Omit<ViewRule, "prompt">)[];
  pose?: string;
  consistency: string[];
  framing: string;
  reason?: string;
};

export function viewChecklist(project: ProjectConfig, asset: Pick<ProjectAsset, "id" | "kind">): ViewChecklist {
  const pose = poseRule(project, asset.kind);
  const reason = ownViews(project, asset.id)?.reason;
  return {
    asset: asset.id,
    kind: asset.kind,
    views: viewsOf(project, asset).map((view) => ({
      view,
      camera: VIEW_RULES[view].camera,
      facing: VIEW_RULES[view].facing,
    })),
    ...(pose ? { pose } : {}),
    consistency: [CONSISTENCY, ...(project.consistency ? [project.consistency] : [])],
    framing: project.framing,
    ...(reason ? { reason } : {}),
  };
}
