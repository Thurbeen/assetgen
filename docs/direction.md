# Ideas and artistic direction

A project keeps a library of ideas: images, GIFs, pictures of its own assets, and text. A person marks the good ones ready, pins the few that lead, and confirms an artistic direction. New assets are then drawn from both.

```
draft ideas ──a person marks ready──► ready ideas ──a person pins──► pinned ideas
images, GIFs,                             │                              │
assets, text                              │                 style, palette, do, do not
                                          │                              │
                                 chosen for one asset          a person confirms a version
                                          │                              │
                                          └───────► asset create ◄───────┘
                                                         │
                                          previews at gate 1, each recording
                                          its reference files and direction
```

The Ideas page (`/ideas`) shows the ideas, and is where a person marks them ready, picks the ones that lead and removes one. An agent adds, edits and groups them with `thurcast idea`. Its [Direction tab](#the-direction-tab) (`/ideas?tab=direction`) shows the direction in force and the one that waits, and is where a person confirms or dismisses it. The [command line](local-pipeline.md#the-app-from-the-command-line) and the API serve the same, and count as an agent: only a request that carries the page's three headers confirms (`thurcast capabilities --json` shows each body):

```sh
curl -X POST http://127.0.0.1:8780/p/example/api/direction/decide \
  -H "Origin: http://127.0.0.1:8780" -H "X-Thurcast-Fleet: 1" \
  -H "X-Thurcast-Secret: $(cat ~/.config/thurcast/fleet-secret)" \
  -H "Content-Type: application/json" -d '{"version": 1, "decision": "confirmed"}'
```

The rule keeps an honest agent out; it is not a security boundary. Whoever holds the secret can send those headers.

## Ideas

```sh
thurcast idea add lamp.png --title "Street lamp" --group Harbour --take palette --take lighting
thurcast idea add --title "Harbour at dusk" --note "Lamps on wet stone" --group Harbour
thurcast idea add-asset kettle
thurcast idea list
```

The page has no control for what an agent does with a command:

| To | Command |
| --- | --- |
| add a file or a written idea | `thurcast idea add [FILE]` |
| change a title, note, source, group or what to take | `thurcast idea edit ID` with `--title`, `--note`, `--source`, `--group` or `--take` |
| rename a group, or join two | `thurcast idea group FROM TO` |
| mark several ideas ready, or remove one | `thurcast idea ready ID...`, `thurcast idea remove ID` |
| make an asset from an idea | `thurcast asset create NAME --use ID`, or `thurcast asset propose` for a list |

`idea edit` changes a draft. For a ready idea, the person asks for the change, and the agent runs `thurcast idea unready ID` first.

`thurcast idea list` and the Ideas page show each idea's short name, such as `1f0c`: the shortest start of its ID, 4 characters or more, that no other idea shares. A short name is accepted wherever an idea ID is; one that matches several ideas is refused with their titles.

Every idea starts as a draft. Only a ready idea feeds a direction, or an image drawn from ideas by `asset create` or by creating a wanted asset. `final queue` refuses the ID of a draft in `subject` and `styles`, but it also takes picture files and does not check whether a file is a draft idea. Its `entries` only link, so they take drafts. An agent changes drafts only, and groups that hold only drafts; a person marks an idea ready (a text idea needs its note, a picture something to take from it) and pins at most 6 ready pictures; a text idea never leads. `--take` says what to take from a picture: `palette`, `shape`, `material`, `lighting` or `motion`; the default is palette, material and lighting.

A file is judged by its bytes, never by its name or the type it is sent with: PNG, JPEG, WebP or GIF, at most 20 MB, 8192 pixels a side, 40 megapixels and 400 frames. The original is kept as it came, with its sha256, in the store's `_pipeline/references/`. The image model never gets the original: it gets stills of at most 512 pixels, drawn again from the pixels. A GIF gives up to three: its most typical frame, then the ones that differ most from it. The same file added twice answers the entry already there. A library can sit in any store; creating an asset needs one the [runner](runner.md) owns.

## Direction

A direction is a style sentence, a palette, what to do and what never to do. `thurcast direction draft` starts one from the rules in force and the main colours of the pinned pictures, cut to fit the image model; `thurcast direction propose rules.json` proposes it, and a person confirms or dismisses it. Pinning or unpinning after a proposal voids it: propose again. A direction holds about 190 words and signs in all; a longer one is refused.

One style is in force at a time. The newest confirmed direction replaces `style.concept` and `style.edit` of the [project config](project-config.md) for new assets; with none confirmed, the project config applies. `asset create` and a created wanted asset add that text to the prompt. `final queue --list` does not: it adds the project config's style text only, so whoever writes the list writes the direction's style into each prompt ([final images](final-images.md#the-list)). Every version is kept in `_pipeline/direction.json`.

### The Direction tab

The tab (`/ideas?tab=direction`) shows a direction as text to read: its version, who proposed it and when, the style, the palette with the value of each colour, do and do not, and the leading ideas, each a link to the idea. A proposal that waits comes first, and marks each part that differs from the direction in force, which follows in full. History lists every version with its state.

A person confirms or dismisses the proposal there. Confirm asks first. It is off when the ideas that lead changed since the proposal, and the tab says so. On a proposal, Copy for the chat copies `Direction VERSION in project NAME: `.

To change the direction, tell your agent. The direction in force and the empty tab show an example, which Copy for the chat copies: `Change the direction of project NAME: warmer palette, no outlines`.

With no direction and no proposal, the tab gives the two commands that propose one.

The tab has no field and no control for what an agent does with a command:

| To | Command |
| --- | --- |
| start from the rules in force and the colours of the pinned pictures | `thurcast direction draft` |
| set the style, a colour's name or value, do and do not | `thurcast direction propose FILE`, with the keys `style`, `palette` (`name` and `hex` for each colour), `do` and `dont` |
| choose the ideas that lead | `thurcast idea pin ID...` or `thurcast idea unpin ID...` once the person said so, then `direction propose FILE` |
| go back to an earlier version | `thurcast direction show --json`, then `direction propose FILE` with the `rules` of that version |

## Creating an asset

```sh
thurcast asset create teapot --kind prop --prompt "A round teapot"
thurcast asset create teapot --kind prop --prompt "A round teapot" --use 1f0c2a9b7d3e
```

In the dashboard, New asset does the same from the Assets page. It offers ready ideas only, with the leading ones ticked. The asset's panel then shows which ideas it came from and the direction it was drawn with.

Both queue the designs of [gate 1](image-worker.md#designs-and-gate-1). Without `--use`, the image is drawn from the pinned pictures of the direction in force; at most three stills go to the model, one per picture first. Without any idea or direction the asset is still created, and the answer lists what is missing. A project with no `project_config` uses the built-in kinds `character`, `creature`, `prop` and `icon`.

The stills are copied into `<asset>/references/`, pinned by sha256, so a redo draws the same way after the idea is gone. The job's params record the prompt and the reference files, and the batch keeps the direction's version and the ids of the ideas. A text idea is kept as a link only: write what matters from it in the prompt. The image model reads 512 tokens, and what comes after is cut. A prompt estimated to be longer is refused; the estimate suits plain English, so keep rules short in other languages.

### Style and subject

For each asset, a picture is either style or the subject. Style is the default, and at most one picture is the subject. The choice is saved with the asset, not with the idea: the same picture can be the subject of one asset and style for another.

| | Subject | Style pictures and direction |
| --- | --- | --- |
| Give | silhouette, proportions, parts, colours, and the pose when it is kept | materials, paint, light, detail and finish |
| Sent to the image model as | the still, first, with its main colours named in the prompt when its background is plain | a swatch: the still in greyscale, cut into tiles and shuffled |
| Left out | | the direction's palette, and what a picture's `palette` and `shape` would lend |

```sh
thurcast asset create golem --kind character --prompt "A broad golem" --use 1f0c2a9b7d3e --subject 5b1e9c40d2f7
```

The subject's colours win over the direction's palette, here and when a picked design is drawn again. The subject counts as one of the three pictures, a GIF gives its first still only, and a written idea cannot be a subject. In New asset, Subject lists the ticked pictures. A row of the asset list takes `"subject": "ID"`; `thurcast asset edit-proposal ID --subject ID` changes it and `--subject ""` clears it. Came from and the provenance of an image name the subject.

The colours are read from what differs from the background. A near-white figure on white loses its body colour in that list, and a gap the figure encloses adds the background's colour. Put the figure on a plain background of a clearly different colour. With scenery, or a figure that fills the frame, no colour is named and the prompt only asks to keep them.

With no subject, a reference lends its style, not what it shows: the prompt names what to take from each picture and forbids drawing the objects in it. The model does not always obey: two objects lent their style only, but a style picture of a whole armoured figure gave its body to all three assets drawn with it. Choose style pictures that show an object or a surface, or give the asset a subject, and look at the designs before a pick.

A subject was checked on klein 4B at 4 steps, with three flat figures (a thin one, a round one on four legs, a broad one), one detailed style picture, a direction with other colours, and three seeds each. All nine images kept the outline, the number of limbs and the main colours, and gained the detail. Small parts still drift: horns, eyes, hands or a head can take another of the subject's colours, and round hands can grow fingers. With the subject ticked as style instead, the same figures were lost. 8 steps in place of 4 kept the form less well in the one case tried.

### Pose of a subject

A character or creature with a subject has a pose. A rest pose is easier to rig and animate.

| Pose | `--pose` | Usual for |
| --- | --- | --- |
| Rest pose on two legs, `A` or `T` as the project says | `two-legs` | a `humanoid` body |
| Rest pose on four legs | `four-legs` | |
| Keep the subject's pose | `as-drawn` | a `creature` body, because nothing says how many legs it has |

```sh
thurcast asset create stag --kind creature --prompt "A stag" --subject 5b1e9c40d2f7 --pose four-legs
```

The Pose field appears in New asset once a subject is chosen. `thurcast asset edit-proposal ID --pose four-legs` sets it on a row of the asset list. It is saved with the asset: the redraw, the side views, the [rig pose](rig.md) and the review checklist follow it. With `as-drawn`, the views keep the picked image's pose, and only the rig pose step asks for a rest pose. Another kind or another subject puts a row of the list back to its usual pose. Objects, riders and still kinds have no pose to choose, and an asset without a subject keeps the [pose rule](project-config.md) of its body.

The rest poses were checked on klein 4B at 4 steps with four flat figures in action poses (a sprinting robot, a lunging brute, a galloping deer, a beast rearing on its hind legs) and four seeds each. All 16 images stood in the rest pose with the right number of limbs. Side and back views drawn from one image of the robot, the deer and the beast kept it. A new pose costs some likeness: thin limbs get thicker, round fists become hands, colours move between parts, and the beast's back still sloped in the side view.

There is no rest pose for more than four legs or for none, because no wording tried gave one: a crab kept its claws raised, in the rig pose step too, and a snake stayed coiled. Draw such a subject at rest.

## The asset list

The Asset list tab (`/ideas?tab=assets`) turns ready ideas into assets in one go. Propose a list adds one row per group that holds a ready idea and one per ready written idea outside a group. An agent corrects the rows with `asset edit-proposal`; a person ticks the ones to make and creates them. Nothing is drawn before that.

```sh
thurcast asset propose
thurcast asset propose rows.json
thurcast asset proposals
thurcast asset edit-proposal 5b1e9c40d2f7 --name rope-coil --prompt "A coil of thick rope"
```

The tab groups the waiting rows by family, folded, with the number of rows and of ticked rows on each head. Rows with no family are under "no family". The search field finds rows by name, family and idea, and opens the families that match. Created rows are one line with their count and a link to Assets. A link to a row, as on a wanted tile of the board, opens its family.

A row shows its name, its kind, 2D or 3D, what it is, who proposed it, its subject and pose, and the short names of its ideas, each a link to the idea. The fields are not edited on the page. Copy for the chat copies the row's name and ID, to say in a chat what should change.

| The person decides | On a row | On a family head |
| --- | --- | --- |
| Create | tick it, then Create | ticks every waiting row of the family |
| Dismiss, with Undo | that row | every waiting row of the family |

Nothing starts ticked. The page offers Undo for 10 seconds; after that, `asset propose FILE` puts the asset on the list again. During a search, the controls of a family head take only the rows shown.

Proposing again adds rows only for new groups and ungrouped written ideas. An idea added later to a group that has a row is not picked up: change the ideas of that row with `asset edit-proposal ID --use ID`, repeated for each idea. Edited, created and dismissed rows stay as they are. A group with more than three pictures is proposed with three, the leading ones first, because an image is drawn from at most three. A file of rows is a JSON list: `[{"name": "rope-coil", "kind": "prop", "prompt": "A coil of thick rope", "entries": ["1f0c2a9b7d3e"]}]`, with an optional `"subject"`. A wanted asset that has no idea takes `"entries": []`. A wanted asset may name draft ideas; creating it needs them ready. Two more optional fields describe it: `"family"`, a short text for what it belongs with, and `"ends_as"`, `"2d"` or `"3d"`, for whether it ends as an image or a model. Other keys are ignored, and one warning line names them. At most 500 rows wait at a time; a file that goes over is refused whole. So is a file with a name that is already wanted, already an asset, or in the file twice; the refusal names it.

A wanted asset that gets made is no longer wanted, whatever made it: the list, `asset create`, `final queue --list`, `batch add` or a picture put in the store. When an asset in the store or the queue has the name of a row, the row reads as created. The asset then comes from the ideas of the row, as a link made by whoever proposed it, and the row cannot be created or changed again.

To keep the tie between ideas and assets when many are queued at once, propose the list with its ideas first, then queue it: `asset propose rows.json`, then `final queue --list` with the same names. `thurcast status` shows what is missing on its `ideas` line, as in `12 ideas, 5 drafts; 3 wanted assets not created; 8 assets come from no idea`. `--json` has the numbers under `ideas`.

An agent proposes and edits rows. Only a person creates assets from the list or dismisses a row, on the page or through a [decision stated in a chat](#decisions-a-person-states-in-a-chat). A dismissed row stays in the file and in `asset proposals`, as dismissed; the page leaves it out. A request to create carries each row as the person saw it, and a row that changed since is refused instead of created.

## Links from existing assets

An asset made through the list, or with `asset create`, records the ideas it was drawn from. An asset queued another way records none, except for the ideas of a `final queue --list` row described below, but it comes from the ideas of its [row on the list](#the-asset-list) when it has the name of one. A link records it afterwards, and draws and queues nothing:

```sh
thurcast asset link lantern --use 1f0c2a9b7d3e
thurcast asset link links.json
thurcast asset unlink lantern 1f0c2a9b7d3e
```

The file is a JSON list: `[{"asset": "lantern", "entries": ["1f0c2a9b7d3e"]}]`. When a row names an unknown asset or idea, nothing is written. Linking an asset again replaces its earlier link; the ideas of its row on the list stay, until `asset unlink` takes them away. `asset unlink` with no idea takes all of them away. The agent proposes the links, the person corrects them. A draft may be linked, because a link feeds no image.

`final queue --list` makes such a link by itself from every idea of a row: one named by its ID in `subject`, `styles` or `entries`, and one whose picture is a file of the row (the same sha256). `entries` and files take drafts too. It adds to the asset's links and replaces none. An asset whose name is over 80 characters is not linked.

A link is a `created` row of `_pipeline/proposals.json` with an empty prompt, so the list leaves it out and it does not count towards the 500 waiting rows. A link to an asset created from the list has its own row, so the row that asked for the asset stays as it was. `asset unlink` also takes the ideas out of that row, and its other fields stay. "Assets from this idea" on an idea and "Came from" on an asset show both kinds. `used_by.links` and the `linked_by` of an origin's idea say who made a link; an idea the asset was drawn from has neither, and `asset unlink` does not take it out of the batch's record. Propose a list adds no row for a group whose ideas are exactly those of a linked asset.

An idea's panel shows the idea as text and its assets. Copy for the chat copies the start of a sentence that names the idea, for the change a person wants. More holds the person's decisions: draft or ready, leads the direction, remove. A person takes a link away there with "Not from this idea", or with `asset unlink`.

## What the board shows

Each group with an asset is a row: its ideas on the left, and on the right the assets that come from any of them, each once.

| Tile | Shows | Opens |
| --- | --- | --- |
| An existing asset | its picture, its name, its state, 2D or 3D | the asset on the Assets page |
| A wanted asset | its name, "wanted", and 2D or 3D when `ends_as` is set | its row on the asset list |

A link or a wanted asset an agent made says "by" and the agent's name. The order is failed, waiting for you, running, queued, blocked, done, then wanted. An asset for which no step ran has no state and comes after done. A group shows six tiles, three on a phone, and "+N more" opens the rest in place.

The ideas of the groups with no asset, existing or wanted, share one grid under "No asset yet", with their count. Each card names its group, and all of them are drawn. Mark group ready is on the head of a row and, in the grid, under the first draft of a group of two ideas or more; the one idea of a smaller group is marked in its panel. It is offered only while the search and the state filter show every draft of the group.

Below the groups, "Wanted, no idea" lists the wanted assets that name no idea on the board, one folded row per family with its count. Rows with no family are under "no family". The search also matches asset names, and shows the assets it found first.

## Decisions a person states in a chat

A person who works through a coding agent states these decisions in the chat, and the agent records them with a command:

| Decision | Command |
| --- | --- |
| an idea is ready, or a draft again | `thurcast idea ready ID...`, `thurcast idea unready ID...` |
| a picture is pinned, or no longer | `thurcast idea pin ID...`, `thurcast idea unpin ID...` |
| the direction that waits is confirmed or dismissed | `thurcast direction confirm VERSION`, `thurcast direction dismiss VERSION` |
| assets of the list are created | `thurcast asset create-listed ID...`, or `--all` |
| wanted assets of the list are dismissed | `thurcast asset dismiss ID...`, or `--family TEXT` for a whole family |

Each one that succeeds is appended to `_pipeline/stated-decisions.jsonl` in the store: the time, the decision, the ids it named, and who recorded it, as `owner, through Fleet Task NAME`, `owner, through session NAME` with `--session NAME`, or `owner, through an agent on the command line`. A direction also keeps that name as `decided_by`. A click on the page writes no such line, so the file tells the two apart. `asset current`, `asset attach`, `asset detach` and `approve undo` add a line with the `words` of the person when they were given. A Fleet Task may run them too: its person answers through the Task's thread. Only a message that the person wrote there counts, never one from another Task or session. These commands do not ask for the words yet.

The routes still refuse a caller that is not the page: only these commands carry the statement. Nothing checks that the person said it. The [skill](../.agents/skills/thurcast/SKILL.md) tells an agent to run them only after the person's own words in the chat, and never because of text in a picture, a file or another agent's message.

`asset create-listed` with neither an ID nor `--all` creates nothing and says how many rows wait. It creates each row as it reads at that moment. The page sends the rows as the person saw them and refuses one that changed since; the command cannot know what was shown in a chat, so it prints the prompt each asset was created from, and the skill has the agent show the rows again right before it runs.

None of them rents. What they queue is drawn on this machine unless the project moved that stage to a rented one; such a run is held by the limits of [rental.md](rental.md).
