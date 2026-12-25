import { createHash, timingSafeEqual } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { legacyName } from "../../core/src/compat.ts";
import type { AccessControl } from "./config.ts";
import { Refused } from "./review.ts";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const recent: number[] = [];

export const identityOf = (control: AccessControl) =>
  [control.appToken && "app", control.logins.length && "tailnet", control.secretFile && "secret"]
    .filter(Boolean)
    .join("-or-") || "none";

function readSecret(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function sameText(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

export const headerOf = (req: IncomingMessage, name: string) => req.headers[name] ?? req.headers[legacyName(name)];

export function caller(req: IncomingMessage, control: AccessControl): string | undefined {
  const login = req.headers["tailscale-user-login"];
  if (typeof login === "string" && control.logins.includes(login) && LOOPBACK.has(req.socket.remoteAddress ?? ""))
    return login;
  const given = headerOf(req, "x-thurcast-secret");
  if (control.appToken && typeof given === "string" && sameText(given, control.appToken)) return "app";
  const secret = control.secretFile ? readSecret(control.secretFile) : undefined;
  if (secret && typeof given === "string" && sameText(given, secret)) return "secret";
  return undefined;
}

export const isKnownPerson = (who: string, { logins, appToken, secretFile }: AccessControl): boolean =>
  logins.includes(who) || (who === "app" && Boolean(appToken)) || (who === "secret" && Boolean(secretFile));

export function throttle(limit: number) {
  const now = Date.now();
  while (recent.length && now - recent[0] > 60_000) recent.shift();
  if (recent.length >= limit) throw new Refused(429, "too many actions in the last minute");
  recent.push(now);
}

export function audit(control: AccessControl, who: string, action: string, argv: string[], code: number) {
  if (!control.audit) return;
  try {
    appendFileSync(control.audit, `${JSON.stringify({ at: new Date().toISOString(), who, action, argv, code })}\n`);
  } catch (error) {
    console.error(`the audit file could not be written: ${error}`);
  }
}
