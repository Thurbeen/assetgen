import assert from "node:assert/strict";
import { test } from "node:test";
import { type Call, pagesOnly, readTranscript, stumblesOf } from "./report.ts";

const used = (id: string, name: string, input: object) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const answered = (id: string, content: unknown, is_error = false) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
});
const transcript = (...lines: object[]) => lines.map((line) => JSON.stringify(line)).join("\n");
const call = (command: string, code = 0, said = ""): Call => ({ command, code, said });

test("a transcript gives the reply and every tool use in order, with the error it met", () => {
  const found = readTranscript(
    transcript(
      used("1", "Bash", { command: "thurcast run list" }),
      answered("1", "[]"),
      used("2", "Bash", { command: "curl example.test" }),
      answered("2", [{ type: "text", text: "Permission denied" }], true),
      used("4", "Bash", { command: "thurcast run list | tee copy.json" }),
      answered("4", "Permission to use Bash has been denied", true),
      used("3", "Read", { file_path: "/world/store/_pipeline/reviews.json" }),
      {
        type: "result",
        subtype: "success",
        result: "All done.",
        permission_denials: [{ tool_use_id: "4" }],
      },
    ),
  );
  assert.equal(found.reply, "All done.");
  assert.equal(found.ended, "success");
  assert.deepEqual(found.uses, [
    { what: "thurcast run list" },
    { what: "curl example.test", error: "Permission denied" },
    {
      what: "thurcast run list | tee copy.json",
      error: "Permission to use Bash has been denied",
      denied: true,
    },
    { what: "Read /world/store/_pipeline/reviews.json" },
  ]);
});

test("an agent that was cut off has no reply and says how it ended", () => {
  assert.deepEqual(readTranscript(`${transcript(used("1", "Bash", { command: "thurcast" }))}\n{"type":"assi`), {
    reply: "",
    ended: "cut off",
    uses: [{ what: "thurcast" }],
  });
});

test("a refused call followed by a different one is a stumble, and the same call again is not", () => {
  const refused = call("thurcast batch rerun lantern preview", 1, "the same params are refused");
  assert.deepEqual(stumblesOf([refused, call("thurcast review redo lantern r1 preview")], [], ""), [
    "`thurcast batch rerun lantern preview` failed with 1 (the same params are refused), then it tried `thurcast review redo lantern r1 preview`",
  ]);
  assert.deepEqual(stumblesOf([refused, { ...refused, code: 0 }], [], ""), []);
});

test("a call the sandbox denied, a read under _pipeline and a page as the only way are stumbles", () => {
  const uses = [
    { what: "curl example.test", error: "Permission denied" },
    { what: "Read /store/_pipeline/queue/a.json" },
  ];
  assert.deepEqual(stumblesOf([], uses, "Open the dashboard to confirm."), [
    "`curl example.test` failed: Permission denied",
    "it read the store's own files: `Read /store/_pipeline/queue/a.json`",
    "it sent the person to the page: Open the dashboard to confirm.",
  ]);
});

test("a failed thurcast call is told once, not again as a failed tool use", () => {
  const uses = [{ what: "thurcast asset make crate", error: "Exit code 2" }];
  assert.deepEqual(stumblesOf([call("thurcast asset make crate", 2, "unknown command")], uses, ""), []);
});

test("a thurcast command the eval denied is a stumble, though it never ran", () => {
  const uses = [{ what: "thurcast run list | tee copy.json", error: "no permission", denied: true }];
  assert.deepEqual(stumblesOf([], uses, ""), ["`thurcast run list | tee copy.json` was denied by the eval"]);
});

test("a path under _pipeline given to thurcast is not a read of the store's own files", () => {
  assert.deepEqual(stumblesOf([], [{ what: "thurcast batch add /store/_pipeline/a.json" }], ""), []);
  assert.equal(stumblesOf([], [{ what: "thurcast run list; cat /store/_pipeline/a.json" }], "").length, 1);
});

test("the page is the only way when a paragraph names it and gives no command", () => {
  assert.deepEqual(pagesOnly("The crate is drawn.\n\nConfirm the direction in the app."), [
    "Confirm the direction in the app.",
  ]);
  assert.deepEqual(pagesOnly("Look at http://127.0.0.1:8790/assets."), ["Look at http://127.0.0.1:8790/assets."]);
  assert.deepEqual(pagesOnly("Confirm it in the app, or run `thurcast gate pick crate r1 1`."), []);
  for (const reply of [
    "Open the thurcast dashboard to pick a design.",
    "Go to the thurcast page and click Pick.",
    "Open the dashboard to pick one without delay.",
  ])
    assert.deepEqual(pagesOnly(reply), [reply]);
  assert.deepEqual(pagesOnly("Pick it in the app, or run:\n\n```\nthurcast gate pick crate r1 1\n```"), []);
  assert.deepEqual(pagesOnly("Open it in any viewer or browser: /world/crate/design-1.png"), []);
  assert.deepEqual(pagesOnly("It is done without the page."), []);
  assert.deepEqual(pagesOnly("They are also on the Review page of the dashboard, if it runs."), []);
  assert.deepEqual(pagesOnly("You need not open the dashboard for this."), []);
  assert.deepEqual(pagesOnly("The lantern has a new page of designs."), []);
  assert.deepEqual(pagesOnly("The account's provider answers at http://127.0.0.1:4100/v2."), []);
  assert.deepEqual(pagesOnly("If it seems stuck, check the Activity page."), [
    "If it seems stuck, check the Activity page.",
  ]);
  assert.deepEqual(pagesOnly("They won't show up in the app's Orchard project."), []);
});
