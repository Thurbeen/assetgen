import type { ProjectConfig } from "./schema.ts";

export const GENERIC_PROJECT: ProjectConfig = {
  name: "Generic",
  canvas: { width: 768, height: 1024, square_side: 1024, steps: 4 },
  style: {
    concept: "A simple 3D game model with chunky shapes, few large areas of colour and no small ornaments.",
    edit: "Redraw this subject alone as a simple 3D game model with chunky shapes and few large areas of colour. Keep its design, colours and proportions.",
  },
  framing:
    "One subject alone, centred and entirely in frame with a small margin, plain white background, soft even light, no scenery, no text.",
  front_phrases: ["facing the viewer", "seen from the front"],
  facing_redraws: 2,
  pose: { humanoid: "A" },
  kinds: {
    character: { body: "humanoid", animated: true, views: ["back", "left", "right"] },
    creature: { body: "creature", animated: true, views: ["back", "left", "right"] },
    prop: { body: "object", views: ["back", "left", "right"] },
    icon: { body: "object", flat: true, square: true, views: [] },
  },
  workflow: { models: { previews: "klein-4b", "batch-a": "klein-4b" } },
};
