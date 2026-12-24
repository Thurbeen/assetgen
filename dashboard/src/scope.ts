import { existsSync } from "node:fs";
import { NAME } from "../../core/src/compat.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import type { Scope } from "./api.ts";

type InProject = { dashboard: { projects: { id: string }[] }; config: { id: string } };

export const commandIn = ({ dashboard, config }: InProject, words: string): string =>
  `${NAME} ${words}${dashboard.projects[0]?.id === config.id ? "" : ` --project ${config.id}`}`;

export function missingStore(scope: Scope): string | undefined {
  const { store } = scope.config;
  return existsSync(store)
    ? undefined
    : `the store ${store} cannot be found: mount its disk, or name its new place with ${commandIn(scope, "settings set store PATH")}`;
}

export function storeOf(scope: Scope): string {
  const missing = missingStore(scope);
  if (missing) throw new Refusal(missing);
  return scope.config.store;
}
