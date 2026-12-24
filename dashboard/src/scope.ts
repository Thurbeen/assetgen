import { existsSync } from "node:fs";
import { NAME } from "../../core/src/compat.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import type { Scope } from "./api.ts";

export const commandIn = ({ dashboard, config }: Scope, words: string): string =>
  `${NAME} ${words}${dashboard.projects[0]?.id === config.id ? "" : ` --project ${config.id}`}`;

export function storeOf(scope: Scope): string {
  const { store } = scope.config;
  if (!existsSync(store))
    throw new Refusal(
      `the store ${store} cannot be found: mount its disk, or name its new place with ${commandIn(scope, "settings set store PATH")}`,
    );
  return store;
}
