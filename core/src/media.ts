export type Media = "image" | "model" | "other";

const MEDIA: Record<string, Media> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
  glb: "model",
  gltf: "model",
  obj: "model",
  fbx: "model",
};

export const mediaOf = (file: string): Media => MEDIA[file.split(".").pop()?.toLowerCase() ?? ""] ?? "other";
