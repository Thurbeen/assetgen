import { readFileSync } from "node:fs";
import { FINAL_MODELS } from "./final.ts";
import { isSecretName, opensTheModel, removeSecret, saveSecret, SecretRefused } from "./rental/secrets.ts";

const USAGE = `usage: node core/src/cli.ts secret <command> huggingface

  save    read the token on standard input and keep it in the OS keychain:
          secret save huggingface < ~/path/to/token-file
  check   ask Hugging Face whether the token may download the final model; prints
          yes or no, and exits 1 on no
  remove  delete the token from the keychain`;

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

export async function runSecret([verb, name = "", ...more]: string[]): Promise<number> {
  if (verb === "--help" || verb === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (!isSecretName(name) || more.length > 0 || !["save", "check", "remove"].includes(verb ?? "")) {
    console.error(USAGE);
    return EXIT_USAGE;
  }
  try {
    if (verb === "check") {
      const granted = await opensTheModel(process.env, FINAL_MODELS["flux-3-image-klein"].repo);
      console.log(granted ? "yes" : "no");
      return granted ? 0 : EXIT_FAILED;
    }
    if (verb === "save") saveSecret(process.env, name, readFileSync(0, "utf8"));
    else removeSecret(process.env, name);
    console.log(verb === "save" ? "saved in the keychain" : "removed from the keychain");
    return 0;
  } catch (error) {
    if (!(error instanceof SecretRefused)) throw error;
    console.error(`thurcast: ${error.message}`);
    return EXIT_FAILED;
  }
}
