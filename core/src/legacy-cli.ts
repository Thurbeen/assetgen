#!/usr/bin/env node
import { FORMER_NAME, NAME } from "./compat.ts";

console.error(`${NAME}: ${FORMER_NAME} is deprecated, use ${NAME}`);
await import("./cli.ts");
