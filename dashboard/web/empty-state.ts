import { ICONS, type IconKey } from "./icons.ts";
import { esc } from "./labels.ts";

export type EmptyAction = { label: string; href: string } | { label: string; action: string };

const button = (act: EmptyAction) =>
  "href" in act
    ? `<a class="btn approve big" data-nav href="${esc(act.href)}">${esc(act.label)}</a>`
    : `<button type="button" class="btn approve big" data-action="${esc(act.action)}">${esc(act.label)}</button>`;

export const emptyState = (art: IconKey, title: string, sentence: string, act: EmptyAction, below = "") =>
  `<section class="empty-state" role="status"><span class="empty-ring" aria-hidden="true"><svg class="ic"><use href="#${ICONS[art]}"/></svg></span><h2 class="empty-title">${esc(title)}</h2><p>${esc(sentence)}</p>${button(act)}${below}</section>`;
