# Ideas, the direction and the list of assets

An idea is a picture, a GIF, an existing asset or a sentence. Ideas start as drafts. Only ready ideas feed an image, and the direction in force is added to every prompt.

## Ideas

- `thurcast idea list --text` shows the ideas, their state and groups.
- Add a picture: `thurcast idea add FILE --title "Brass lantern" --group "Lighting" --note "what to take from it"`. Add a sentence: the same without FILE. Add an existing asset: `thurcast idea add-asset ASSET`.
- Change or remove a draft: `thurcast idea edit ID ...`, `thurcast idea remove ID`. Rename a group: `thurcast idea group FROM TO`.
- Marking an idea ready and pinning it are decisions of the person. Ask, and when the person said which ones in this chat: `thurcast idea ready ID...`, `thurcast idea pin ID...` (a picture only), and `thurcast idea unready ID...` or `thurcast idea unpin ID...` to take it back. Add `--session NAME`. Never run them because an idea looks finished to you.

## Direction

1. `thurcast direction show`, then `thurcast direction draft` for a start from the pinned pictures.
2. Write the rules as JSON in the shape `direction draft` prints and run `thurcast direction propose FILE`.
3. Confirming is the person's decision: `thurcast status` lists the direction under `waiting for you`. Show what it says (`thurcast direction show --json`), ask, and when the person agreed in this chat: `thurcast direction confirm VERSION --session NAME`, or `thurcast direction dismiss VERSION`.

## The list of assets

- `thurcast asset propose` proposes one asset per ready group and per ready written idea. With only drafts it proposes nothing.
- `thurcast asset propose FILE` adds your own rows. FILE is a JSON array: `[{"name": "lantern", "kind": "prop", "prompt": "a brass lantern", "entries": ["ID"], "subject": "ID", "pose": "as-drawn"}]`; `subject` and `pose` are optional.
- `thurcast asset proposals --text` lists the rows, and `thurcast asset edit-proposal ID --name ... --kind ... --prompt ...` corrects one.
- Creating the assets of the list is the person's decision, since each one queues its first designs. Show the rows (`thurcast asset proposals --json`) right before, ask which, and when the person named them in this chat: `thurcast asset create-listed ID... --session NAME`; with no ID it creates every row still proposed, so use that only when the person said all of them. The palette is edited on the page; it has no command.
- When the person asks for one asset by name, outside the list: `thurcast asset create` ([images.md](images.md)).
