import Type, { type Static } from "typebox";
import { clearSecret, lookupSecret, storeSecret } from "./keychain.ts";

export const SecretName = Type.Enum(["huggingface"], {
  description: "a secret of the OS keychain, saved with secret save NAME; huggingface is a Hugging Face access token",
});
export type SecretName = Static<typeof SecretName>;

const HUGGING_FACE = "https://huggingface.co";
const CHECK_TIMEOUT_MS = 30_000;
const MAX_LENGTH = 512;

const LABELS: Record<SecretName, string> = { huggingface: "Hugging Face token" };

export const isSecretName = (name: string): name is SecretName => Object.hasOwn(LABELS, name);

export class SecretRefused extends Error {}

export const missingSecret = (name: SecretName) =>
  `no ${LABELS[name]} is in the keychain: save it with secret save ${name} < FILE`;

export function saveSecret(env: NodeJS.ProcessEnv, name: SecretName, given: string) {
  const value = given.trim();
  if (!value || value.length > MAX_LENGTH || /\s/.test(value))
    throw new SecretRefused(`the ${LABELS[name]} must be one word of up to ${MAX_LENGTH} characters on standard input`);
  try {
    storeSecret(env, name, LABELS[name], value);
  } catch {
    throw new SecretRefused(`secret-tool could not store the ${LABELS[name]}`);
  }
}

export function removeSecret(env: NodeJS.ProcessEnv, name: SecretName) {
  try {
    clearSecret(env, name);
  } catch {
    throw new SecretRefused(`secret-tool could not clear the ${LABELS[name]}`);
  }
}

export async function opensTheModel(env: NodeJS.ProcessEnv, repo: string): Promise<boolean> {
  const token = lookupSecret(env, "huggingface");
  if (token === undefined) throw new SecretRefused(missingSecret("huggingface"));
  const answer = await fetch(`${env["HF_ENDPOINT"] || HUGGING_FACE}/api/models/${repo}/auth-check`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  }).catch(() => {
    throw new SecretRefused("Hugging Face did not answer: ask again");
  });
  if (answer.ok) return true;
  if ([401, 403, 404].includes(answer.status)) return false;
  throw new SecretRefused(`Hugging Face answered ${answer.status}: ask again`);
}
