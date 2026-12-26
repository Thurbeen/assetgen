# Previews, the lead design and final images

## First designs of an asset

`thurcast asset create NAME --kind KIND --prompt "what it is" [--use ID]... [--subject ID] [--pose two-legs|four-legs|as-drawn] [--designs N] [--seed N]`

- It queues a batch that draws the designs with the direction in force, and prints the batch title and what is missing for the style.
- `--use` names ready ideas that lend their style; without it the pinned ones are used. `--subject` names the one ready picture whose form and colours the asset keeps: name the subject in the prompt and leave the style to the direction. With a subject, a character is drawn in a rest pose on two legs; `--pose four-legs` is for a four-legged creature and `--pose as-drawn` keeps the pose of the subject.
- An idea that is still a draft is refused: see [direct.md](direct.md).
- Then run the batch: `thurcast batch run BATCH`. Previews are drawn on this machine and cost nothing, unless a stage of the batch is placed on a rented machine: `thurcast batch run BATCH --dry-run --text` says where each stage runs.

## Show the designs and record the pick

1. `thurcast sheet previews [ASSET...] [--round ROUND]` writes one PNG with a row per asset and a numbered cell per design, and prints its absolute path. Show that file in the chat. The legend in `cells` gives the round each design is in and the path of each original.
2. Ask which design leads, naming a cell by its asset and number, as in "lantern 2". "The second one" must name an asset and a design: say what you understood.
3. `thurcast estimate pick ASSET ROUND DESIGN` says what the pick would start and what it costs. Tell the person when it is not free.
4. `thurcast gate pick ASSET ROUND DESIGN --seen VALUE` records the pick. VALUE is what `thurcast sheet previews` printed for that round. When rentals are off, or the project names no batch A template, the pick is recorded, no batch is queued, and the answer says why.
5. To change a pick that already started: `thurcast gate repick ASSET ROUND DESIGN --seen VALUE` stops the batch of the old pick and keeps its outputs. `thurcast gate restore ASSET ROUND DESIGN --seen VALUE` makes an earlier pick lead again.

## Redo a design with a change

"Redo the lantern with less detail" is a new version of the previews with a changed prompt, beside the old one:

1. `thurcast batch rerun-params ASSET preview` shows the params of the last previews.
2. `thurcast batch rerun ASSET preview --set KEY=VALUE` queues the new previews with the edit laid over them; the same params are refused. Put the change in the prompt param it shows, in the words of the person.
3. `thurcast batch run BATCH`, then show the new previews beside the old ones: `thurcast sheet compare ASSET ROUND ROUND`.

## Final images on a rented GPU

Final images are drawn by a stronger model on a rented machine, so they cost money: read [rent.md](rent.md) first.

Before queueing a list, record it with `thurcast asset propose FILE`, naming the ideas each asset comes from, and tie existing assets with `thurcast asset link FILE` ([direct.md](direct.md)). A name queued later then shows under its ideas by itself.

For a list, you write the style: run `thurcast direction show` and put the style, palette and rules in force into each prompt of the file. `final queue` does not add them. It prints the direction in force, or "no direction is confirmed": check your prompts against it before the batch is released. A picked preview keeps the style it was drawn with.

A picture in the list is the ID of a ready idea or a file. A file is not checked: it may be a draft idea. The asset is linked to each idea you name by its ID, and to an idea whose picture the file is. Name other ideas the asset comes from in `"entries": ["ID"]`, drafts and written ideas too: they are linked and nothing is drawn from them. An unknown ID there is refused and nothing is queued.

1. `thurcast final queue [--list FILE | --asset ID]... --max-cost USD --hold` queues the batch on hold, which rents nothing. Without `--list` it takes the picked previews. `--any-gpu` lets it use any listed GPU type that holds the model, the cheapest first, and `--max-price USD` leaves out those above a price per hour. Always pass `--hold`.
2. `thurcast batch run BATCH --dry-run --text` prints the projected cost against each limit. Give it to the person.
3. Releasing and starting it is the person's decision: they press Release on the Activity page, then Start a run on the Pipeline page. `thurcast batch resume BATCH` releases it too, but a run you start is held to the agent cap: do neither unless the person asked.
4. `thurcast final report BATCH` lists each image with its absolute path, preview, seed, reviewer and measured cost.

Every final image is reviewed by a person before it is shown or shared. That review has no command yet: `status` lists it as `review its images`, and the person does it on the Review page.
