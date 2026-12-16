#!/usr/bin/env node
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import { reportLines, verifyStore } from "./verify.ts";

const USAGE = `usage: node core/src/cli.ts verify [--store PATH] [--json]
       node core/src/cli.ts check mesh|uv|texture|silhouette|lod ...   (check --help)

  verify   recompute the sha256 of every file a manifest names; exit 1 when a
           file is missing, differs, or a manifest breaks the contract

  --store PATH   the asset store; default: the ASSETGEN_STORE variable
  --json         print the report as JSON

example: node core/src/cli.ts verify --store ~/assets --json`;

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

function refuse(message: string): never {
  console.error(`assetgen: ${message}\n\n${USAGE}`);
  process.exit(EXIT_USAGE);
}

function options() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        store: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    refuse((error as Error).message);
  }
}

async function verify(): Promise<void> {
  const { values, positionals } = options();
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (positionals.length !== 1 || positionals[0] !== "verify")
    refuse(`unknown command: ${positionals.join(" ") || "(none)"}`);

  const store = values.store ?? (process.env.ASSETGEN_STORE || undefined);
  if (!store) refuse("no store: pass --store PATH or set ASSETGEN_STORE");
  if (!statSync(store, { throwIfNoEntry: false })?.isDirectory()) refuse(`--store ${store} is not a folder`);

  const report = await verifyStore(store).catch((error: NodeJS.ErrnoException) => {
    if (error.code) refuse(`--store ${store} cannot be read: ${error.code}`);
    throw error;
  });
  console.log(values.json ? JSON.stringify(report, null, 1) : reportLines(report).join("\n"));
  process.exitCode = report.ok ? 0 : EXIT_FAILED;
}

if (process.argv[2] === "check") {
  const { runCheck } = await import("./mesh/cli.ts");
  process.exitCode = await runCheck(process.argv.slice(3));
} else {
  await verify();
}
