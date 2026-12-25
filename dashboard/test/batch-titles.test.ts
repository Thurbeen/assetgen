import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, test } from "node:test";
import { batch, stage } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, lines, thurcast } from "./command-support.ts";

describe("a batch is shown by its title and still answers to its name", () => {
  test("every report prints the title, JSON holds both, and both start the batch", () => {
    const at = emptyProject();
    const added = answer<{ added: string; title: string }>(
      at,
      "batch",
      "add",
      fileOf(
        "one.json",
        batch(at.world, "props-1", ["lantern"], [stage("picture"), stage("shape", { needs: ["picture"] })]),
      ),
    );
    assert.deepEqual([added.added, added.title], ["props-1", "Picture, Shape for lantern"]);
    const second = fileOf("two.json", batch(at.world, "props-2", ["anvil"], [stage("picture")]));
    assert.match(
      lines(at, "batch", "add", second, "--title", "Props, second pictures"),
      /Props, second pictures: queued/,
    );
    const reports = [["batch", "list"], ["status"], ["board", "show"], ["run", "list"]];
    for (const words of reports) {
      const said = lines(at, ...words);
      assert.match(said, /Picture, Shape for lantern/, words.join(" "));
      assert.match(said, /Props, second pictures/, words.join(" "));
      assert.doesNotMatch(said.replaceAll(/next: .*$/gm, ""), /props-[12]/, words.join(" "));
    }
    assert.match(lines(at, "run", "show", "anvil"), /Props, second pictures/);
    const listed = answer<{ batches: { name: string; title: string }[] }>(at, "batch", "list").batches;
    assert.deepEqual(
      listed.map(({ name, title }) => [name, title]),
      [
        ["props-1", "Picture, Shape for lantern"],
        ["props-2", "Props, second pictures"],
      ],
    );
    assert.match(lines(at, "batch", "run", "props-1"), /batch Picture, Shape for lantern: done/);
    assert.match(lines(at, "batch", "run", "Props, second pictures"), /batch Props, second pictures: done/);
    assert.equal(thurcast(at, "batch", "run", "no such batch", "--json").code, 1);
  });

  test("run show orders the steps by their needs and start, not by the order of the config", () => {
    const at = emptyProject();
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    config.projects[0].steps = { order: ["shape", "picture"] };
    writeFileSync(at.config, JSON.stringify(config));
    const stages = [stage("picture"), stage("shape", { needs: ["picture"] })];
    answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", ["lantern"], stages)));
    answer(at, "batch", "run");
    assert.match(lines(at, "run", "show", "lantern"), /picture done, .*shape done/);
  });
});
