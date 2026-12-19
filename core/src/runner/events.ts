import { legacyName } from "../compat.ts";
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { RunnerEvent } from "./schema.ts";

export type Publisher = (event: RunnerEvent) => Promise<void>;

export const BOARD = "assetgen";

const PUBLISH_TIMEOUT_MS = 10_000;

export const silent: Publisher = async () => {};

function onPath(program: string, path: string): string | undefined {
  return path
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, program))
    .find((candidate) => {
      try {
        accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

export function fleetPublisher(env: NodeJS.ProcessEnv = process.env): Publisher | undefined {
  const fleet = onPath("fleet", env.PATH ?? "");
  if (!fleet) return undefined;
  return ({ type, subject, key, correlation, data }) =>
    new Promise((resolve, reject) => {
      const argv = [
        "event",
        "publish",
        "--board",
        BOARD,
        "--type",
        legacyName(type),
        "--subject",
        subject,
        "--key",
        key,
        "--correlation",
        correlation,
        "--data",
        JSON.stringify(data),
      ];
      execFile(fleet, argv, { env, timeout: PUBLISH_TIMEOUT_MS }, (error, _stdout, stderr) =>
        error ? reject(new Error(`fleet event publish: ${stderr.trim() || error.message}`)) : resolve(),
      );
    });
}
