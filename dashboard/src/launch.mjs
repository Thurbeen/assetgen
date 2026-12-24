#!/usr/bin/env node
const EXIT_CRASHED = 3;
const argv = process.argv.slice(2);
const asJson = argv.includes("--json") || (!argv.includes("--text") && !process.stdout.isTTY);

try {
  const { main } = await import("./cli.ts");
  process.exitCode = await main(argv);
} catch (error) {
  const message = `the command line could not start: ${error instanceof Error ? error.message : String(error)}`;
  console.error(asJson ? JSON.stringify({ error: message }) : message);
  process.exitCode = EXIT_CRASHED;
}
