# Regenerate an asset

The person says what is wrong with an asset. `thurcast asset regenerate` makes a new version of the whole asset: the steps of the version it starts from run again with their recorded settings, and only what you name changes. The old version stays. Do not write a new batch or stage for this, and do not ask again for pictures, seeds, resolution or limits: they are recorded.

1. Read what made it: `thurcast asset steps ASSET --text`.
2. Choose the settings the person's words call for, and no others. Thurcast does not read the comment, so a comment alone changes nothing and is refused. Say which settings you will change, old and new, before you start.
3. See the plan and the cost, with nothing queued:

   ```sh
   thurcast asset regenerate lantern --comment "the handle is too thick" \
     --set picture.prompt+=", thin handle" --dry-run --text
   ```

4. When it rents, tell the person the cost and the limits it prints, and wait for their yes. Then run the command without `--dry-run`.
5. Show the result: `thurcast asset compare lantern --text`, and its sheet. Every result waits for its review as its gate says. Never approve it yourself ([review.md](review.md)).

What to pass:

- `--comment TEXT`: the person's words, as they said them.
- `--set STEP.KEY=VALUE` changes a setting; `--set STEP.KEY+=TEXT` adds to a recorded text. STEP is the step's name or its label. A wrong name is refused with the ones that exist.
- `--new-seed`: another try with the same settings. Every recorded seed takes the smallest number not used yet.
- `--from STEP` keeps the steps before it. It starts from the current version; `--version N` starts from another one.
- Several assets with the same fault go in one command: `thurcast asset regenerate lantern anvil --comment ...`.

What it answers, step by step:

- `runs again`, with each change, or `kept`.
- `waits`: it needs a step that cannot run, or a choice of the person.
- `cannot be repeated`: the reason is beside it. When the texture of the asset already ran, a new cutout or shape stops there: tell the person before you start. For a model made outside Thurcast, make the new file from the new picture, then `thurcast asset add-model ASSET MODEL.glb --still RENDER.png`: it joins the new version by its picture.

A version that rents is queued on hold. After the person agreed to the cost, type the two commands of the answer: `thurcast batch resume BATCH`, then `thurcast batch run BATCH`. A refusal for the agent cap, a ceiling or a switch is for the person to settle ([rent.md](rent.md)).

## Requests

`thurcast status` and `thurcast asset requests --text` list what people asked for. A request holds the person's words, the assets, the step and the version. It is not an approval, and not a yes to a cost: follow the same steps with it.

- Answer one: `thurcast asset regenerate --request ID --set STEP.KEY=VALUE`, or with `--new-seed`. It marks the request done.
- Close one without running: `thurcast asset request-dismiss ID --reason "TEXT"`.
