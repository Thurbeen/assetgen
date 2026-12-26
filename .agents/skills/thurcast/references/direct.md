# Ideas, the direction and the list of assets

An idea is a picture, a GIF, an existing asset or a sentence. Ideas start as drafts. `thurcast asset create` and creating a wanted asset draw from ready ideas only, and add the direction in force to the prompt. `thurcast final queue --list` adds no direction and does not check whether a picture file is a draft idea: you write the style into each prompt, from `thurcast direction show` ([images.md](images.md)).

## Ideas

- `thurcast idea list --text` shows the ideas, their state and groups.
- The first word of each line is the idea's short name, also shown on its card on the Ideas page. A short name, at least 4 characters, is accepted wherever an idea ID is.
- Add a picture: `thurcast idea add FILE --title "Brass lantern" --group "Lighting" --note "what to take from it"`. Add a sentence: the same without FILE. Add an existing asset: `thurcast idea add-asset ASSET`.
- Change or remove a draft: `thurcast idea edit ID ...`, `thurcast idea remove ID`. Rename a group: `thurcast idea group FROM TO`.
- Marking an idea ready and pinning it are decisions of the person. Ask, and when the person said which ones in this chat: `thurcast idea ready ID...`, `thurcast idea pin ID...` (a picture only), and `thurcast idea unready ID...` or `thurcast idea unpin ID...` to take it back. Add `--session NAME`. Never run them because an idea looks finished to you.

## Direction

1. `thurcast direction show`, then `thurcast direction draft` for a start from the pinned pictures.
2. Write the rules as JSON in the shape `direction draft` prints (`style`, `palette` with a `name` and `hex` for each colour, `do`, `dont`) and run `thurcast direction propose FILE`. The page has no field for them: to change a direction, propose it again with the change. To go back to an earlier version, propose its `rules` from `thurcast direction show --json`.
3. Confirming is the person's decision: `thurcast status` lists the direction under `waiting for you`. Show what it says (`thurcast direction show --json`), ask, and when the person agreed in this chat: `thurcast direction confirm VERSION --session NAME`, or `thurcast direction dismiss VERSION`.

## The list of assets

- `thurcast asset propose` proposes one asset per ready group and per ready written idea. With only drafts it proposes nothing.
- `thurcast asset propose FILE` adds your own rows. FILE is a JSON array: `[{"name": "lantern", "kind": "prop", "prompt": "a brass lantern", "entries": ["ID"], "subject": "ID", "pose": "as-drawn"}]`; `subject` and `pose` are optional. For a wanted asset with no idea yet, write `"entries": []` and say what it belongs with in `"family": "Dock props"`; `"ends_as"` is `"2d"` or `"3d"`, the form the finished asset has. Both are optional too. A wanted asset may name draft ideas; creating it needs them ready. Other keys are ignored, and one warning line names them. At most 500 rows may wait.
- Before you queue a list any way, with `thurcast final queue --list`, `thurcast asset create` or `thurcast batch add`, record what is wanted with `thurcast asset propose FILE`, naming the ideas in `entries`. An asset queued later under the same name then shows under those ideas by itself. Tie assets that exist already with `thurcast asset link FILE`.
- A name that is already wanted or already an asset is refused, and nothing of the file is written.
- `thurcast asset proposals --text` lists the rows, and `thurcast asset edit-proposal ID --name ... --kind ... --prompt ...` corrects one.
- Creating the assets of the list is the person's decision, since each one queues its first designs. Show the rows (`thurcast asset proposals --json`) right before, ask which, and when the person named them in this chat: `thurcast asset create-listed ID... --session NAME`; with no ID it creates nothing and says how many rows it would have created. Use `--all` in place of the IDs only when the person said all of them: a project may hold hundreds of wanted rows, and each queues designs.
- Dismissing wanted assets is the person's decision too. Show the rows first, a family's too (`thurcast asset proposals --json` has each `family`). When the person said which in this chat: `thurcast asset dismiss ID... --session NAME`, or `thurcast asset dismiss --family "Dock props" --session NAME` for every wanted asset of a family. Nothing is deleted: `thurcast asset proposals` still lists them, as dismissed. To want one again, propose it again.
- Record which ideas an existing asset comes from: `thurcast asset link ASSET --use ID --use ID`, or for many assets `thurcast asset link FILE` with `[{"asset": "lantern", "entries": ["ID"]}]`. The agent proposes the links, the person corrects them. It draws and queues nothing, draft ideas may be linked, and a new link replaces the asset's earlier one; the ideas of its row on the list stay until you unlink them. When one row of a file names an unknown asset or idea, nothing is written. `thurcast asset unlink ASSET ID...` takes ideas away, and without an ID all of them. `thurcast final queue --list` adds the links by itself for the ideas a row names and for a picture file that is the picture of an idea. `thurcast idea list --json` shows the links under `used_by`, each with who made it.
- An idea's panel on the Ideas page shows the assets that come from it; the person can take a link away there with "Not from this idea", or ask you for `thurcast asset unlink ASSET ID`.
- When the person asks for one asset by name, outside the list: `thurcast asset create` ([images.md](images.md)).
