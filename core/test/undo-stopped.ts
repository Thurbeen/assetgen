import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { undoApprovals } from "../src/approve-list.ts";
import { useBulkRoot } from "../src/bulk.ts";

const [store = "", call = "", by = "", what = "", nth = "0", bulk = ""] = process.argv.slice(2);
const CHANGES = ["renameSync", "rmSync", "unlinkSync", "writeFileSync", "copyFileSync", "openSync"] as const;
const { renameSync } = fs;
let changes = 0;
let copiesDeleted = 0;

function beforeTheChange(name: string, path: string) {
  if (name === "rmSync" && path.endsWith(".being-removed")) copiesDeleted++;
  if (++changes !== Number(nth)) return;
  if (what === "kill") process.kill(process.pid, "SIGKILL");
  if (what === "bulk-away") {
    renameSync(bulk, `${bulk}-away`);
    console.log(JSON.stringify({ deleted_until_then: copiesDeleted }));
  }
}

for (const name of CHANGES) {
  const change = fs[name] as (...args: unknown[]) => unknown;
  const opensToRead = (args: unknown[]) => name === "openSync" && (args[1] === undefined || args[1] === "r");
  Object.assign(fs, {
    [name]: (...args: unknown[]) => {
      if (!opensToRead(args)) beforeTheChange(name, String(args[0]));
      return change(...args);
    },
  });
}
syncBuiltinESMExports();
useBulkRoot(store, bulk);
const undone = undoApprovals(store, call, by);
console.log(JSON.stringify({ changes, undone }));
