# Final images on a rented GPU

`final queue` draws concept images with a stronger model than an 8 GB card can hold, on one GPU rented for the batch. An image starts from a list or from a preview picked at gate 1.

```mermaid
flowchart LR
  L[a list: prompt, subject, styles] --> Q[final queue]
  P[picked previews] --> Q
  Q --> D[batch run --dry-run: projected cost]
  D --> R[batch run: one rented machine draws the batch]
  R --> X[machine deleted]
  R --> G[owner gate: a person reviews each image]
```

```sh
uv run thurcast final queue --list images.json --max-cost 2 --hold
uv run thurcast batch run final-1 --dry-run
uv run thurcast batch resume final-1
uv run thurcast batch run final-1
uv run thurcast final report final-1
```

The commands act on the first project of the dashboard config, or on `--project ID`, with its store and its project config (the generic one when it names none). `node core/src/cli.ts final queue --store PATH --project FILE` does the same on a store no dashboard config names.

Without `--list`, it draws every asset with a picked preview, or each `--asset ID`. A preview sent back afterwards holds its final image; another pick does not, so stop the old batch and queue a new one. The batch limit (`--max-cost`) is 2 USD and the GPU (`--gpu`) an NVIDIA A40 unless told otherwise. `--any-gpu` asks instead for every listed type that holds the model, the cheapest first, and `--max-price` leaves out those above a price per hour. The images are the same model, prompts and seeds on each type. A 32 GB card is listed only for prompts drawn as written without reference pictures, up to 1152×1120: that is what was measured (24 GB).

The projected cost counts 300 s of start-up and, for every image, the time of the largest one in the batch: 4 s plus 45 s per megapixel, and 30 s more when the model rewrites the prompt. That is two to five times what an A40 took: 97 s of start-up, 3 s for 512×512 and 11 to 28 s for about one megapixel. The batch limit ends the machine whatever the projection says. A machine that does not answer within 600 s of its creation is deleted. The machine clones the public repository at the pushed commit `--revision`, this checkout's when absent.

FLUX 3 comes with a second model that rewrites each prompt into a full scene description. Its authors advise to keep it, and the text it wrote is in the job's metrics as `captions`. `--as-written` leaves it out and draws each prompt as it is: use it when the prompts already describe the whole picture and nothing may be added.

A run an agent starts is held to the [agent cap](rental.md#estimates-and-the-agent-cap) when it asks for the machine; queueing answers with a warning. With `--hold` it queues the batch on hold, which rents nothing, and `thurcast status` shows it so: a person presses Release on that run on the Activity page, then Start a run on the Pipeline page. An agent's own release rents nothing, and its own run is still held to the cap.

## The list

```json
{
  "images": [
    { "id": "clay-scout", "kind": "character", "prompt": "A clay scout with a round hat", "subject": "scout-sheet.png", "styles": ["clay.png"], "width": 896, "height": 1120, "seed": 5 },
    { "id": "blue-lamp", "kind": "icon", "prompt": "A blue clay lamp", "width": 512, "height": 512 }
  ]
}
```

| Field | Rule |
| --- | --- |
| `id` | the asset's name in the store |
| `kind` | a kind of the [project config](project-config.md) |
| `prompt` | up to 4000 characters |
| `subject` | optional: the picture whose design is kept |
| `pose` | optional, for an animated kind: `two-legs`, `four-legs` or `as-drawn`, as for [a subject](direction.md#pose-of-a-subject) |
| `styles` | optional: up to 3 pictures that lend material and level of detail |
| `width`, `height` | optional, 256 to 2048 in steps of 16: they win over the project's canvas |
| `seed` | optional, 1 when absent |
| `entries` | optional: IDs or short names of the ideas the asset comes from, drafts and written ideas too. They are linked to the asset, and nothing is drawn from them. An asset name over 80 characters is not linked |

A picture is the id of a ready [idea](direction.md) or a PNG, JPEG or WebP file, relative to the list. It is copied into the asset's `references/` folder and pinned by sha256. A file that is the picture of an idea is used even when the idea is a draft, and the asset is then [linked](direction.md#links-from-existing-assets) to that idea, as it is to an idea named by its ID. An unknown field is refused, and so is one picture given twice in a row. Nothing is copied from a list that is refused.

An animated kind gets its [rest pose](project-config.md#pose-rule), and the prompt asks to change the pose and view of the subject and keep its design. `as-drawn` leaves the pose to the subject and the prompt. A creature without a `pose` gets the general rest pose here, while an asset created from a subject keeps its subject's. A picked preview keeps the pose of its brief. Any other kind keeps the subject's silhouette.

Whoever writes the list writes the style: the direction in force is not added to a prompt, only the project config's style text is. Read it with `thurcast direction show` and put it into each prompt. `final queue` prints the direction in force, or "no direction is confirmed", and the batch records its version for each listed image. A picked preview is different: its final image keeps the style text and the direction version the preview was drawn with.

## The model and its licence

`workflow.models.final` in the project config names the model. `flux-3-image-klein` is the only one today, under the [FLUX Kommunity License v1.0](https://huggingface.co/black-forest-labs/flux-3-image-klein/blob/main/LICENSE.md). Read it before you use the images. What it asks of you:

- Commercial use of the images only while you and your affiliates together earn less than US$5,000,000 a year. Above that, you need another licence from Black Forest Labs.
- A review of every image for unlawful or infringing content before it is shown or shared. The stage's owner gate asks a person, and the review is recorded for that image.
- A notice that an image was made with AI, where the law requires one.
- No training of a similar model on the images. The [turn adapter](turn-adapter.md) data set leaves them out.

Attribution is asked of those who distribute the model or a derivative of it. Thurcast distributes neither: the machine downloads the weights from Hugging Face.

The weights are gated. Accept the licence on the model's page, make a read-only Hugging Face token, and save it from a file:

```sh
node core/src/cli.ts secret save huggingface < ~/path/to/token-file
node core/src/cli.ts secret check huggingface    # yes or no
```

The token stays in the OS keychain. [Secrets on a rented machine](rental.md#secrets-on-a-rented-machine) says how it reaches the machine.

If another model takes over, the next candidates are Qwen-Image-Edit-2511 (Apache-2.0) and HiDream-O1-Image (MIT).
