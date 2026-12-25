export type ModelPin = {
  name: string;
  repository: string;
  revision: string;
  licence: string;
  alias?: string;
};

const MIT_WITH_DINOV3 = "MIT; its DINOv3 image encoder: DINOv3 License";

export const FLUX_3_IMAGE_KLEIN = {
  name: "FLUX 3 image klein",
  repository: "black-forest-labs/flux-3-image-klein",
  revision: "3b767ff9b5261d71645e2ec49d87d298d955238d",
  licence: "FLUX Kommunity License v1.0",
} satisfies ModelPin;

export const TRELLIS_2 = {
  name: "TRELLIS.2",
  repository: "Comfy-Org/TRELLIS.2",
  revision: "430a9d09b2416687018c8fe8edced2ad4858a439",
  licence: MIT_WITH_DINOV3,
} satisfies ModelPin;

export const DIRECT3D_V3 = {
  name: "Direct3D-V3",
  repository: "Comfy-Org/Direct3D-v3",
  revision: "d6b7eb5bc6ca5909b14d58597931144b80558d91",
  licence: MIT_WITH_DINOV3,
} satisfies ModelPin;

export const BIREFNET_ONNX = {
  name: "BiRefNet",
  repository: "onnx-community/BiRefNet-ONNX",
  revision: "534d3c82d3bb8b2f0867db6dfbc3a525b8e42f67",
  licence: "MIT",
} satisfies ModelPin;

export const MODELS: ModelPin[] = [
  FLUX_3_IMAGE_KLEIN,
  TRELLIS_2,
  DIRECT3D_V3,
  BIREFNET_ONNX,
  {
    name: "FLUX.2 klein 4B",
    repository: "black-forest-labs/FLUX.2-klein-4B",
    revision: "e7b7dc27f91deacad38e78976d1f2b499d76a294",
    licence: "Apache-2.0",
    alias: "flux2-klein-4b",
  },
  {
    name: "FLUX.2 klein base 4B",
    repository: "black-forest-labs/FLUX.2-klein-base-4B",
    revision: "a3b4f4849157f664bdbc776fd7453c2783562f4d",
    licence: "Apache-2.0",
  },
  {
    name: "Z-Image-Turbo",
    repository: "Tongyi-MAI/Z-Image-Turbo",
    revision: "f332072aa78be7aecdf3ee76d5c247082da564a6",
    licence: "Apache-2.0",
    alias: "z-image-turbo",
  },
  {
    name: "BiRefNet",
    repository: "ZhengPeng7/BiRefNet",
    revision: "e2bf8e4460fc8fa32bba5ea4d94b3233d367b0e4",
    licence: "MIT",
  },
  {
    name: "TripoSG",
    repository: "VAST-AI/TripoSG",
    revision: "2c1c516d22d58db486a058d98d31bb6177344e06",
    licence: "MIT",
  },
];

const SHORTEST_REVISION = 8;
const COMMIT = /^[0-9a-f]{8,40}$/;

const isAt = (pin: ModelPin, place: string, revision: string) =>
  (place === pin.repository || place.startsWith(`${pin.repository}/`) || place === pin.alias) &&
  revision.length >= SHORTEST_REVISION &&
  pin.revision.startsWith(revision);

export type ReportedModel = { name?: string; repository?: string; revision?: string; licence?: string };

export function modelOf(reported: string | null): ReportedModel | undefined {
  if (!reported) return undefined;
  const at = reported.indexOf("@");
  if (at < 0) return COMMIT.test(reported) ? { revision: reported } : { name: reported };
  const [place, revision] = [reported.slice(0, at), reported.slice(at + 1)];
  const pin = MODELS.find((model) => isAt(model, place, revision));
  if (!pin) return { repository: place, revision };
  return { name: pin.name, repository: pin.repository, revision: pin.revision, licence: pin.licence };
}
