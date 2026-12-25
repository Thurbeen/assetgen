import { createHash } from "node:crypto";

export const tagOf = (body: string | Buffer): string => `"${createHash("sha1").update(body).digest("base64url")}"`;
