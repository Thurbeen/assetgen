# Ideas, the direction and the list of assets

An idea is a picture, a GIF, an existing asset or a sentence. Ideas start as drafts. Only ready ideas feed an image, and the direction in force is added to every prompt.

## Ideas

- `thurcast reference list --text` shows the ideas, their state and groups.
- Add a picture: `thurcast reference add FILE --title "Brass lantern" --group "Lighting" --note "what to take from it"`. Add a sentence: the same without FILE. Add an existing asset: `thurcast reference add-asset ASSET`.
- Change or remove a draft: `thurcast reference edit ID ...`, `thurcast reference remove ID`. Rename a group: `thurcast reference group FROM TO`.
- Marking an idea ready and pinning it are decisions of the person. There is no command for them yet: say that the idea is saved as a draft and that it becomes ready on the Ideas page.

## Direction

1. `thurcast direction show`, then `thurcast direction draft` for a start from the pinned pictures.
2. Write the rules as JSON in the shape `direction draft` prints and run `thurcast direction propose FILE`.
3. Confirming is the person's decision. There is no command for it yet: say that direction N waits on the Ideas page. `thurcast status` lists it under `waiting for you`.

## The list of assets

- `thurcast asset propose` proposes one asset per ready group and per ready written idea. With only drafts it proposes nothing.
- `thurcast asset propose FILE` adds your own rows. FILE is a JSON array: `[{"name": "lantern", "kind": "prop", "prompt": "a brass lantern", "entries": ["ID"], "subject": "ID", "pose": "as-drawn"}]`; `subject` and `pose` are optional.
- `thurcast asset proposals --text` lists the rows, and `thurcast asset edit-proposal ID --name ... --kind ... --prompt ...` corrects one.
- Creating the assets of the list is the person's decision and has no command yet: the person does it on the Ideas page. The palette is edited on the page too.
- When the person asks for one asset by name, outside the list: `thurcast asset create` ([images.md](images.md)).
