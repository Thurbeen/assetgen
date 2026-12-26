import { esc } from "./labels.ts";

export type ModelPreview = {
  shows: "model" | "picture" | "nothing";
  address: string | null;
  tag: string | null;
  says: string | null;
};
export type Modelled = { model?: string; preview?: ModelPreview };

export const MODEL_STILL = "model-still";

const pictureAt = (address: string, shows: ModelPreview["shows"]) =>
  `<img${shows === "model" ? ` class="${MODEL_STILL}"` : ""} loading="lazy" decoding="async" width="160" height="160" src="${esc(address)}" alt="">`;

export function modelPicture(preview: ModelPreview | undefined, blank: string): string {
  const empty =
    !preview || preview.shows === "nothing" ? `<span class="pic-blank" aria-hidden="true">${blank}</span>` : "";
  return `${empty}${preview?.address ? pictureAt(preview.address, preview.shows) : ""}`;
}

export const previewSays = (preview: { says?: string | null } | undefined): string =>
  preview?.says ? `<span class="preview-says" title="${esc(preview.says)}">${esc(preview.says)}</span>` : "";
