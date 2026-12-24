import type { SubjectPose } from "../schema/references.ts";
import { type Body, type Kind, type ProjectConfig, parseProject, SIDES, type Side, type View } from "./schema.ts";

export type ProjectAsset = { id: string; kind: string; prompt: string; subject?: string; pose?: SubjectPose };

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

const ARMS = {
  A: "arms held down and out at about 45 degrees and clear of the body",
  T: "arms straight out to the sides level with the shoulders and clear of the body",
} as const;

const POSES = {
  A: `Neutral rig-ready A pose: standing straight, ${ARMS.A}, legs apart, hands open with the fingers apart, nothing held across the body, not an action pose.`,
  T: `Neutral rig-ready T pose: standing straight, ${ARMS.T}, legs apart, hands open with the fingers apart, nothing held across the body, not an action pose.`,
  creature:
    "Neutral rig-ready rest pose: standing still, every limb visible and apart from the body and from the other limbs, tail and wings clear of the body, not an action pose.",
} as const;

const ON_ALL_FOURS =
  "Neutral rig-ready rest pose: standing still on all fours, four legs and no arms, the back level, every leg straight under the body and apart from the others, tail and wings clear of the body, not an action pose.";

const REDRAWN = {
  A: `standing straight and still on its two legs in an A pose: legs apart, both ${ARMS.A}`,
  T: `standing straight and still on its two legs in a T pose: legs apart, both ${ARMS.T}`,
  "four-legs":
    "after it has come down onto all fours and stands still: an animal on four legs and no arms, its own feet flat on the ground, each leg straight, the back level, the long body seen from the front behind the lowered head and the chest. It is the same kind of animal, as slim or as heavy as in image 1",
} as const;

const SHADOWS = {
  none: "No cast shadow on the ground or the background: the subject shows only its own shading.",
  ground: "A soft shadow on the ground right under the subject, and its own shading.",
} as const;

export const FLAT = "A flat 2D image, seen straight on: no perspective, no depth, no side or top showing.";

const FLAT_ON_A_FIELD =
  "A flat 2D image, seen straight on: no perspective, no depth, no side or top showing, centred with an even margin.";

const BACKGROUNDS = {
  dark: "One subject alone, centred and entirely in frame, on a plain black field: no gradient, no scenery, no text.",
  "full-bleed":
    "A full-bleed texture that fills the whole image edge to edge and tiles seamlessly on every side: no background, no frame, no border, no single subject.",
  composed:
    "A full composed design that fills the whole image with its own background and layout: no plain field, no frame.",
} as const;

const backgroundOf = (project: ProjectConfig, asset: AssetRef) =>
  ownRules(project, asset.id)?.background ?? kindOf(project, asset.kind).background ?? "field";

const onAField = (project: ProjectConfig, asset: AssetRef) => ["field", "dark"].includes(backgroundOf(project, asset));

export function framingRule(project: ProjectConfig, asset: AssetRef): string {
  const background = backgroundOf(project, asset);
  return background === "field" ? project.framing : BACKGROUNDS[background];
}

export const shadowRule = (project: ProjectConfig): string => SHADOWS[project.shadow ?? "none"];

export const SHADOW_ON_APPROVED =
  "A cast shadow on an approved image is a note, never a redraw: it goes only when the image is redrawn for another reason. A new image keeps the no-shadow rule.";

const shadowOf = (project: ProjectConfig, asset: AssetRef) =>
  onAField(project, asset) ? shadowRule(project) : undefined;

export function kindOf(project: ProjectConfig, kind: string): Kind {
  const found = Object.hasOwn(project.kinds, kind) ? project.kinds[kind] : undefined;
  if (!found)
    throw new Error(`the kind ${kind} is not in the project ${project.name}: ${Object.keys(project.kinds).join(", ")}`);
  return found;
}

type AssetRef = Pick<ProjectAsset, "id" | "kind" | "subject" | "pose">;

const ownRules = (project: ProjectConfig, asset: string) =>
  project.assets && Object.hasOwn(project.assets, asset) ? project.assets[asset] : undefined;

const VIEWS: View[] = ["front", ...SIDES];

export function sidesOf(project: ProjectConfig, asset: AssetRef): Side[] {
  const kind = kindOf(project, asset.kind);
  if (kind.flat) return [];
  const wanted = ownRules(project, asset.id)?.views ?? kind.views;
  return SIDES.filter((side) => wanted.includes(side));
}

export const viewsOf = (project: ProjectConfig, asset: AssetRef): View[] => ["front", ...sidesOf(project, asset)];

const riderPose = (pose: keyof typeof ARMS) =>
  `Rig-ready rider and mount, drawn as two separate parts that touch but do not merge: the rider sits upright on the mount in the neutral ${pose} pose, ${ARMS[pose]}, hands open with the fingers apart, legs clear of the mount's body, holding nothing; the mount stands still in its neutral rest pose, every limb visible and apart from its body and from the other limbs, tail and wings clear of the body. Not an action pose.`;

export const bodyOf = (project: ProjectConfig, asset: AssetRef): Body =>
  ownRules(project, asset.id)?.body ?? kindOf(project, asset.kind).body;

export function poseRule(project: ProjectConfig, asset: AssetRef): string | undefined {
  const { animated } = kindOf(project, asset.kind);
  const body = bodyOf(project, asset);
  if (!animated || body === "object") return undefined;
  if (body === "rider") return riderPose(project.pose.humanoid);
  if (asset.pose === "four-legs") return ON_ALL_FOURS;
  if (asset.pose === "two-legs") return POSES[project.pose.humanoid];
  return body === "humanoid" ? POSES[project.pose.humanoid] : POSES.creature;
}

export function usualPose(project: ProjectConfig, asset: AssetRef): SubjectPose | undefined {
  const body = bodyOf(project, asset);
  if (!kindOf(project, asset.kind).animated || body === "object" || body === "rider") return undefined;
  return body === "humanoid" ? "two-legs" : "as-drawn";
}

export function redrawnPose(project: ProjectConfig, { pose }: Pick<ProjectAsset, "pose">): string | undefined {
  if (pose === "two-legs") return REDRAWN[project.pose.humanoid];
  return pose === "four-legs" ? REDRAWN[pose] : undefined;
}

const keepsItsPose = ({ subject, pose = subject === undefined ? undefined : "as-drawn" }: AssetRef) =>
  pose === "as-drawn";

const posedAsDrawn = (project: ProjectConfig, asset: AssetRef): string | undefined =>
  keepsItsPose(asset) ? undefined : poseRule(project, asset);

const joined = (...parts: (string | undefined)[]) =>
  parts
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");

function sentence(prompt: string): string {
  const said = prompt.trim();
  return !said || /[.!?]$/.test(said) ? said : `${said}.`;
}

function flatRule(project: ProjectConfig, asset: AssetRef): string | undefined {
  if (!kindOf(project, asset.kind).flat) return undefined;
  return onAField(project, asset) ? FLAT_ON_A_FIELD : FLAT;
}

const frontRules = (project: ProjectConfig, asset: ProjectAsset, pose = posedAsDrawn(project, asset)) => [
  VIEW_RULES.front.prompt,
  flatRule(project, asset),
  pose,
  sentence(framingRule(project, asset)),
  shadowOf(project, asset),
];

export const conceptPrompt = (project: ProjectConfig, asset: ProjectAsset, style = project.style.concept): string =>
  joined(
    sentence(asset.prompt),
    ...frontRules(project, asset, asset.subject === undefined ? posedAsDrawn(project, asset) : ""),
    style,
  );

export const redrawPrompt = (project: ProjectConfig, asset: ProjectAsset, editStyle = project.style.edit): string =>
  joined(editStyle, sentence(asset.prompt), ...frontRules(project, asset));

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

export const RIG_POSE =
  "Redraw this exact subject from the approved concept: the same design, parts, proportions and palette. Change only its pose and the camera, as the rules below say.";

export function rigPoseViews(project: ProjectConfig, asset: AssetRef): View[] {
  const own = ownRules(project, asset.id)?.rig_pose;
  if (own) return VIEWS.filter((view) => own.includes(view));
  return poseRule(project, asset) ? viewsOf(project, asset) : [];
}

export const rigPosePrompt = (project: ProjectConfig, asset: ProjectAsset, view: View): string =>
  joined(
    RIG_POSE,
    view === "front" ? VIEW_RULES.front.prompt : (project.view_wording?.[view] ?? VIEW_RULES[view].prompt),
    flatRule(project, asset),
    poseRule(project, asset),
    project.consistency,
    sentence(framingRule(project, asset)),
    shadowOf(project, asset),
    view === "front" ? sentence(asset.prompt) : withoutFrontPhrases(asset.prompt, project.front_phrases),
  );

const FINAL_IMAGE =
  "Redraw the subject of the first image, once, as a finished high-detail image: the same design, proportions, parts and colours in the same places.";

const SAME_FORM = "Keep its silhouette.";

const SAME_POSE = "Keep its pose.";

const FINAL_POSE =
  "The figure is whole and seen straight from the front, with the right number of limbs and each one complete. A weapon or held item stays clear of the body and hides none of it.";

const inThePose = (pose: string | undefined) =>
  `Where the first image shows another pose or view, change it and keep the design${pose ? `: draw it ${pose}` : ""}.`;

const ORIGINAL =
  "The second image is the original of this subject: take a detail from it where the first image lost it.";

const ORDINALS = ["first", "second", "third", "fourth", "fifth"];

export type FinalReferences = { redrawn: 0 | 1 | 2; samples: number };

const LENT_BESIDE_A_SUBJECT = "surface material, finish";
const LENT_WITHOUT_A_SUBJECT = "palette, surface material, lighting";

const sampleRule = (lent: string, at: number) =>
  `Take only the ${lent} and level of detail from the ${ORDINALS[at]} image, and none of its objects.`;

const sampleRules = ({ redrawn, samples }: FinalReferences) =>
  Array.from({ length: samples }, (_, at) =>
    sampleRule(redrawn ? LENT_BESIDE_A_SUBJECT : LENT_WITHOUT_A_SUBJECT, redrawn + at),
  );

export const takesOnlyStyle = (prompt: string) => prompt.includes(sampleRule(LENT_WITHOUT_A_SUBJECT, 0));

const restPoseOf = (project: ProjectConfig, asset: AssetRef) =>
  usualPose(project, asset) === "two-legs" ? "two-legs" : undefined;

export function finalPrompt(
  project: ProjectConfig,
  asset: ProjectAsset,
  references: FinalReferences,
  style = references.redrawn ? project.style.edit : project.style.concept,
): string {
  const stands = asset.pose ?? restPoseOf(project, asset);
  const pose = stands === "as-drawn" ? undefined : poseRule(project, asset);
  const redraws = references.redrawn > 0;
  return joined(
    redraws ? FINAL_IMAGE : undefined,
    references.redrawn === 2 ? ORIGINAL : undefined,
    sentence(asset.prompt),
    VIEW_RULES.front.prompt,
    flatRule(project, asset),
    ...(pose ? [pose, FINAL_POSE] : []),
    redraws
      ? pose
        ? inThePose(redrawnPose(project, { ...(stands ? { pose: stands } : {}) }))
        : stands === "as-drawn"
          ? SAME_POSE
          : SAME_FORM
      : undefined,
    sentence(framingRule(project, asset)),
    shadowOf(project, asset),
    ...sampleRules(references),
    style,
  );
}

export const viewPrompt = (project: ProjectConfig, asset: ProjectAsset, side: Side): string =>
  joined(
    project.view_wording?.[side] ?? VIEW_RULES[side].prompt,
    posedAsDrawn(project, asset),
    CONSISTENCY,
    project.consistency,
    sentence(framingRule(project, asset)),
    shadowOf(project, asset),
    withoutFrontPhrases(asset.prompt, project.front_phrases),
  );

type ViewRuleEntry = { view: View } & Omit<ViewRule, "prompt">;

export type RigPoseChecklist = { views: ViewRuleEntry[]; pose?: string; against: string[] };

const RIG_POSE_AGAINST = [
  "the same design, parts, proportions and palette as the approved concept; only the pose and the camera change",
  "the approved concept stays the concept art: this image sits beside it for the 3D step and never replaces it",
];

export type ViewChecklist = {
  asset: string;
  kind: string;
  views: ViewRuleEntry[];
  pose?: string;
  flat?: string;
  consistency: string[];
  framing: string;
  shadow?: string;
  shadow_on_approved?: string;
  rig_pose?: RigPoseChecklist;
  reason?: string;
};

const ruleEntry = (view: View): ViewRuleEntry => ({
  view,
  camera: VIEW_RULES[view].camera,
  facing: VIEW_RULES[view].facing,
});

export function viewChecklist(project: ProjectConfig, asset: AssetRef): ViewChecklist {
  const pose = posedAsDrawn(project, asset);
  const rigPose = poseRule(project, asset);
  const flat = flatRule(project, asset);
  const shadow = shadowOf(project, asset);
  const reason = ownRules(project, asset.id)?.reason;
  const rigViews = rigPoseViews(project, asset);
  return {
    asset: asset.id,
    kind: asset.kind,
    views: viewsOf(project, asset).map(ruleEntry),
    ...(pose ? { pose } : {}),
    ...(flat ? { flat } : {}),
    consistency: [CONSISTENCY, ...(project.consistency ? [project.consistency] : [])],
    framing: framingRule(project, asset),
    ...(shadow ? { shadow } : {}),
    ...(shadow && (project.shadow ?? "none") === "none" ? { shadow_on_approved: SHADOW_ON_APPROVED } : {}),
    ...(rigViews.length
      ? {
          rig_pose: {
            views: rigViews.map(ruleEntry),
            ...(rigPose ? { pose: rigPose } : {}),
            against: RIG_POSE_AGAINST,
          },
        }
      : {}),
    ...(reason ? { reason } : {}),
  };
}

export function readProject(path: string): ProjectConfig {
  const project = parseProject(path);
  const problems = kindProblems(project);
  if (problems.length > 0) throw new Error(`${path}: ${problems.join("; ")}`);
  return project;
}

const NO_SUBJECT = ["full-bleed", "composed"];

type Built = { views?: readonly string[]; animated?: boolean; body?: string; rig_pose?: readonly string[] };

const builtIn3d = (entry: Built) =>
  Boolean(entry.views?.length || entry.animated || entry.rig_pose?.length || (entry.body && entry.body !== "object"));

function kindProblems(project: ProjectConfig): string[] {
  const flatWithViews = Object.entries(project.kinds)
    .filter(([, kind]) => kind.flat && kind.views.length > 0)
    .map(([name]) => `${name} is flat: it has no views besides the front`);
  const entries: [string, Built & { background?: string }][] = [
    ...Object.entries(project.kinds),
    ...Object.entries(project.assets ?? {}),
  ];
  const noSubject = entries
    .filter(([, entry]) => entry.background && NO_SUBJECT.includes(entry.background) && builtIn3d(entry))
    .map(([name, entry]) => `${name}: a ${entry.background} background has no subject to build in 3D`);
  return [...flatWithViews, ...noSubject];
}

export function projectProblems(project: ProjectConfig, assets: readonly AssetRef[] = []): string[] {
  const shadowInFraming = /shadow/i.test(project.framing) ? ["framing speaks of shadows: use the shadow field"] : [];
  const undeclared = assets.filter((asset) => !Object.hasOwn(project.kinds, asset.kind));
  const strays = undeclared.length
    ? [`${undeclared.map((a) => `${a.id} (${a.kind})`).join(", ")}: kind not declared in ${project.name}`]
    : [];
  const declared = assets.filter((asset) => Object.hasOwn(project.kinds, asset.kind));
  const subjectless = declared
    .filter((asset) => NO_SUBJECT.includes(backgroundOf(project, asset)) && builtFrom(project, asset))
    .map((asset) => `${asset.id}: a ${backgroundOf(project, asset)} background has no subject to build in 3D`);
  return [...kindProblems(project), ...shadowInFraming, ...strays, ...subjectless];
}

const builtFrom = (project: ProjectConfig, asset: AssetRef) =>
  sidesOf(project, asset).length > 0 ||
  rigPoseViews(project, asset).length > 0 ||
  poseRule(project, asset) !== undefined;
